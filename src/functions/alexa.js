// Azure Functions (Node v4 model) entry point. Reuses the same skill as server.js.
const { app } = require('@azure/functions');
const { SkillRequestSignatureVerifier, TimestampVerifier } = require('ask-sdk-express-adapter');
const { skill } = require('../../skill');

const verifiers = process.env.SKIP_ALEXA_VERIFY === '1'
  ? []
  : [new SkillRequestSignatureVerifier(), new TimestampVerifier()];

async function alexaHandler(request, context) {
  const body = await request.text();
  const headers = Object.fromEntries(request.headers.entries()); // lower-case keys, as the verifiers expect

  try {
    await Promise.all(verifiers.map((v) => v.verify(body, headers)));
  } catch (e) {
    context.warn(`Rejected request: ${e.message}`);
    return { status: 400, body: 'Bad request' };
  }

  try {
    const response = await skill.invoke(JSON.parse(body));
    return { status: 200, jsonBody: response };
  } catch (e) {
    context.error(e);
    return { status: 500, body: 'Error' };
  }
}

// authLevel 'anonymous': Alexa cannot send a function key. Security = Alexa signature + skill ID + user allow-list.
app.http('alexa', { methods: ['POST'], authLevel: 'anonymous', route: 'alexa', handler: alexaHandler });
app.http('health', { methods: ['GET'], authLevel: 'anonymous', route: 'health', handler: async () => ({ body: 'ok' }) });

module.exports = { alexaHandler };
