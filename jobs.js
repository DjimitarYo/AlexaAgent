// jobs.js — where agent runs live while Alexa waits.
// Memory store: Docker / Azure (process keeps running after the response).
// Lambda store: every run is an async worker invocation, result in DynamoDB (Lambda freezes after returning).
const { runAgent } = require('./agent');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// ---------- in-memory ----------
function memoryStore() {
  const jobs = new Map(); // userId -> job
  return {
    async start(userId, question) {
      const job = { jobId: newId(), question, done: false, answer: null };
      job.promise = runAgent(userId, question, { onSpeech: (p) => { job.partial = p; } })
        .then((a) => { job.answer = a; })
        .catch((e) => { console.error(e); job.answer = { speech: 'Something went wrong talking to the agent.' }; })
        .finally(() => { job.done = true; });
      jobs.set(userId, job);
      return job.jobId;
    },
    async wait(userId, jobId, ms) {
      const job = jobs.get(userId);
      if (!job || job.jobId !== jobId) return null;
      await Promise.race([job.promise, sleep(ms)]);
      return job.done ? job.answer : (job.partial || null);   // out of time: the spoken part alone, if it is written
    },
    async get(userId) {
      const j = jobs.get(userId);
      return j ? { jobId: j.jobId, done: j.done, answer: j.answer, question: j.question } : null;
    },
    async clear(userId) { jobs.delete(userId); },
  };
}

// ---------- Lambda + DynamoDB ----------
function lambdaStore() {
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, PutCommand, GetCommand, UpdateCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
  const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const lambda = new LambdaClient({});
  const TABLE = process.env.JOBS_TABLE;
  const ttl = () => Math.floor(Date.now() / 1000) + 3600; // items expire after 1 h

  return {
    async start(userId, question) {
      const jobId = newId();
      await db.send(new PutCommand({
        TableName: TABLE,
        Item: { userId, jobId, question, status: 'running', ttl: ttl() },
      }));
      // Fire-and-forget: a second invocation of this same function runs the agent with its own (long) timeout.
      await lambda.send(new InvokeCommand({
        FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify({ agentJob: { userId, jobId, question } })),
      }));
      return jobId;
    },
    async wait(userId, jobId, ms) {
      const until = Date.now() + ms;
      let partial = null;
      while (Date.now() < until) {
        const { Item } = await db.send(new GetCommand({ TableName: TABLE, Key: { userId } }));
        if (Item && Item.jobId === jobId && Item.status === 'done') return Item.answer;
        if (Item && Item.jobId === jobId && Item.partial) partial = Item.partial;
        await sleep(150);
      }
      return partial;   // out of time: the spoken part alone, if the worker has written it (screen text is skipped)
    },
    async get(userId) {
      const { Item } = await db.send(new GetCommand({ TableName: TABLE, Key: { userId } }));
      return Item ? { jobId: Item.jobId, done: Item.status === 'done', answer: Item.answer, question: Item.question } : null;
    },
    async clear(userId) {
      await db.send(new DeleteCommand({ TableName: TABLE, Key: { userId } }));
    },
    // called by the worker invocation
    async runWorker({ userId, jobId, question }) {
      let answer;
      let error;
      const t0 = Date.now();
      // Store the spoken part as soon as it exists, so a slow answer can still be read out without its screen text.
      const onSpeech = (partial) => db.send(new UpdateCommand({
        TableName: TABLE,
        Key: { userId },
        ConditionExpression: 'jobId = :j AND #s = :r',
        UpdateExpression: 'SET partial = :p',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':j': jobId, ':r': 'running', ':p': partial },
      })).catch((e) => { if (e.name !== 'ConditionalCheckFailedException') console.warn(`[speech] ${e.message}`); });
      try { answer = await runAgent(userId, question, { onSpeech }); } catch (e) {
        console.error(e); error = e.message; answer = { speech: 'Something went wrong talking to the agent.' };
      }
      // one line per agent run, so an answer that came too late to be spoken is still visible in the logs
      console.log(`[job] ${JSON.stringify({ job: jobId, user: String(userId).slice(-6), ms: Date.now() - t0, q: question,
        speech: String(answer.speech || '').slice(0, 700), display: answer.display ? true : undefined, error })}`);
      await db.send(new UpdateCommand({
        TableName: TABLE,
        Key: { userId },
        ConditionExpression: 'jobId = :j', // don't overwrite a newer job
        UpdateExpression: 'SET #s = :d, answer = :a, #t = :t',
        ExpressionAttributeNames: { '#s': 'status', '#t': 'ttl' },
        ExpressionAttributeValues: { ':j': jobId, ':d': 'done', ':a': answer, ':t': ttl() },
      })).catch((e) => { if (e.name !== 'ConditionalCheckFailedException') throw e; });
    },
  };
}

const store = process.env.AWS_LAMBDA_FUNCTION_NAME && process.env.JOBS_TABLE ? lambdaStore() : memoryStore();
module.exports = { store };
