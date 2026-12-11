// lambda.js — AWS Lambda entry point (Alexa Skills Kit trigger).
// Alexa invokes Lambda directly, so no HTTPS endpoint or signature check is needed;
// the trigger's Skill ID condition + ALEXA_SKILL_ID in code restrict who can call it.
const { skill } = require('./skill');
const { store } = require('./jobs');

exports.handler = async (event, context) => {
  if (event.agentJob) {                 // async worker invocation (from jobs.js)
    await store.runWorker(event.agentJob);
    return { ok: true };
  }
  return skill.invoke(event, context);  // normal Alexa request
};
