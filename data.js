// data.js — per-user persistent data: conversation history, memory facts, shopping list.
// DynamoDB when DATA_TABLE is set (Lambda), otherwise JSON files in ./data (Docker / local).
const fs = require('fs');
const path = require('path');

function dynamoData() {
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand, PutCommand } = require('@aws-sdk/lib-dynamodb');
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const TABLE = process.env.DATA_TABLE;
  return {
    async get(userId, k) {
      const { Item } = await db.send(new GetCommand({ TableName: TABLE, Key: { userId, k } }));
      return Item ? Item.value : null;
    },
    async put(userId, k, value) {
      await db.send(new PutCommand({ TableName: TABLE, Item: { userId, k, value, updatedAt: Date.now() } }));
    },
  };
}

function fileData() {
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const file = (userId) => path.join(dir, `${userId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-64)}.json`);
  const load = (userId) => { try { return JSON.parse(fs.readFileSync(file(userId), 'utf8')); } catch { return {}; } };
  return {
    async get(userId, k) { return load(userId)[k] ?? null; },
    async put(userId, k, value) {
      const all = load(userId); all[k] = value;
      fs.writeFileSync(file(userId), JSON.stringify(all, null, 2));
    },
  };
}

module.exports = { data: process.env.DATA_TABLE ? dynamoData() : fileData() };
