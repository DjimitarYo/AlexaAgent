#!/usr/bin/env bash
# One-time setup for "deploy from GitHub + read logs from chat". Run in CloudShell:
#   cd ~/alexa-agent && git pull && bash scripts/ci-setup.sh
# Safe to run again: it updates what exists. --new-key replaces the log reader's access key. Run it again after editing samconfig.toml or automations.json
# in CloudShell, so GitHub deploys with the same values (SSM is what the GitHub deploy reads).
#
# What it does:
#  1. GitHub OIDC provider + role gha-home-agent-deploy (only this repo's main branch can assume it)
#  2. copies samconfig.toml and automations.json into SSM SecureStrings under /home-agent/deploy/
#  3. IAM user home-agent-logs-reader (read-only: this function's logs, stack events) and one access key
#  4. 30-day retention on the function's log group
set -euo pipefail
REGION=eu-west-1
STACK=home-agent
FN=$STACK-agent
REPO_SLUG=DjimitarYo/AlexaAgent
ROLE=gha-home-agent-deploy
READER=home-agent-logs-reader
LOG_GROUP=/aws/lambda/$FN
# CloudShell sets AWS_REGION to the console region, and that wins over AWS_DEFAULT_REGION: set both
export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION AWS_PAGER=""

[ -f samconfig.toml ] || { echo "Run this from ~/alexa-agent (samconfig.toml not found here)."; exit 1; }
ACCT=$(aws sts get-caller-identity --query Account --output text)
OIDC_ARN=arn:aws:iam::$ACCT:oidc-provider/token.actions.githubusercontent.com

echo "== 1/4 GitHub sign-in role"
if ! aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$OIDC_ARN" >/dev/null 2>&1; then
  aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com >/dev/null 2>&1 \
  || aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 >/dev/null
  echo "   created the OIDC provider"
fi

# GitHub names the repo in the token either as owner/name or, for newer repos, as owner@id/name@id.
# Both forms are accepted, and both are pinned to the main branch.
META=$(curl -fsS "https://api.github.com/repos/$REPO_SLUG")
FULL=$(echo "$META" | jq -r .full_name); OWNER=${FULL%%/*}; NAME=${FULL##*/}
RID=$(echo "$META" | jq -r .id); OID=$(echo "$META" | jq -r .owner.id)
[ -n "$RID" ] && [ "$RID" != null ] || { echo "Could not read the repo from GitHub."; exit 1; }
cat > /tmp/gha-trust.json <<JSON
{ "Version": "2012-10-17", "Statement": [{
  "Effect": "Allow",
  "Principal": { "Federated": "$OIDC_ARN" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": { "StringEquals": {
    "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
    "token.actions.githubusercontent.com:sub": [
      "repo:$OWNER/$NAME:ref:refs/heads/main",
      "repo:$OWNER@$OID/$NAME@$RID:ref:refs/heads/main" ] } } }] }
JSON
if aws iam get-role --role-name $ROLE >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name $ROLE --policy-document file:///tmp/gha-trust.json
else
  aws iam create-role --role-name $ROLE --assume-role-policy-document file:///tmp/gha-trust.json \
    --description "GitHub Actions deploy of the $STACK SAM stack (main branch of $FULL only)" >/dev/null
fi

# the bucket sam deploy uploads the build to: s3_bucket from samconfig.toml, or SAM's managed bucket
S3B=$(sed -n 's/^ *s3_bucket *= *"\(.*\)" *$/\1/p' samconfig.toml | head -1)
S3B=${S3B:-aws-sam-cli-managed-default-*}
CFN=arn:aws:cloudformation:$REGION:$ACCT
cat > /tmp/gha-policy.json <<JSON
{ "Version": "2012-10-17", "Statement": [
  { "Sid": "Stack", "Effect": "Allow",
    "Action": ["cloudformation:CreateChangeSet","cloudformation:DescribeChangeSet","cloudformation:ExecuteChangeSet",
      "cloudformation:DeleteChangeSet","cloudformation:ListChangeSets","cloudformation:DescribeStacks",
      "cloudformation:DescribeStackEvents","cloudformation:DescribeStackResource","cloudformation:DescribeStackResources",
      "cloudformation:ListStackResources","cloudformation:GetTemplate"],
    "Resource": ["$CFN:stack/$STACK/*", "$CFN:stack/aws-sam-cli-managed-default/*",
      "arn:aws:cloudformation:$REGION:aws:transform/Serverless-2016-10-31"] },
  { "Sid": "Templates", "Effect": "Allow",
    "Action": ["cloudformation:GetTemplateSummary","cloudformation:ValidateTemplate"], "Resource": "*" },
  { "Sid": "BuildBucket", "Effect": "Allow",
    "Action": ["s3:PutObject","s3:GetObject","s3:ListBucket","s3:GetBucketLocation"],
    "Resource": ["arn:aws:s3:::$S3B", "arn:aws:s3:::$S3B/*"] },
  { "Sid": "Function", "Effect": "Allow", "Action": "lambda:*",
    "Resource": "arn:aws:lambda:$REGION:$ACCT:function:$STACK-*" },
  { "Sid": "FunctionRole", "Effect": "Allow",
    "Action": ["iam:GetRole","iam:CreateRole","iam:DeleteRole","iam:PassRole","iam:TagRole","iam:UntagRole",
      "iam:GetRolePolicy","iam:PutRolePolicy","iam:DeleteRolePolicy","iam:AttachRolePolicy","iam:DetachRolePolicy",
      "iam:ListRolePolicies","iam:ListAttachedRolePolicies","iam:UpdateAssumeRolePolicy"],
    "Resource": "arn:aws:iam::$ACCT:role/$STACK-*" },
  { "Sid": "Tables", "Effect": "Allow",
    "Action": ["dynamodb:DescribeTable","dynamodb:CreateTable","dynamodb:UpdateTable","dynamodb:DescribeTimeToLive",
      "dynamodb:UpdateTimeToLive","dynamodb:DescribeContinuousBackups","dynamodb:UpdateContinuousBackups",
      "dynamodb:TagResource","dynamodb:UntagResource","dynamodb:ListTagsOfResource"],
    "Resource": "arn:aws:dynamodb:$REGION:$ACCT:table/$STACK-*" },
  { "Sid": "LogGroup", "Effect": "Allow",
    "Action": ["logs:CreateLogGroup","logs:PutRetentionPolicy","logs:DescribeLogGroups","logs:TagResource"],
    "Resource": "arn:aws:logs:$REGION:$ACCT:log-group:/aws/lambda/$STACK-*" },
  { "Sid": "Schedules", "Effect": "Allow",
    "Action": ["events:PutRule","events:DescribeRule","events:DeleteRule","events:PutTargets","events:RemoveTargets",
      "events:ListTargetsByRule","events:TagResource","events:UntagResource","events:ListTagsForResource"],
    "Resource": "arn:aws:events:$REGION:$ACCT:rule/$STACK-*" },
  { "Sid": "DeploySettings", "Effect": "Allow", "Action": "ssm:GetParameter",
    "Resource": ["arn:aws:ssm:$REGION:$ACCT:parameter/home-agent/deploy/*",
                 "arn:aws:ssm:$REGION:$ACCT:parameter/home-agent/alexa/*"] },
  { "Sid": "DecryptViaSsm", "Effect": "Allow", "Action": "kms:Decrypt", "Resource": "*",
    "Condition": { "StringEquals": { "kms:ViaService": "ssm.$REGION.amazonaws.com" } } } ] }
JSON
aws iam put-role-policy --role-name $ROLE --policy-name deploy --policy-document file:///tmp/gha-policy.json
echo "   role $ROLE is ready (no table delete, no access outside $STACK-*)"

echo "== 2/4 Deploy settings -> SSM"
aws ssm put-parameter --name /home-agent/deploy/samconfig-toml --type SecureString --overwrite \
  --value file://samconfig.toml >/dev/null
echo "   samconfig.toml stored ($(grep -c . samconfig.toml) lines)"
if [ -f automations.json ]; then
  jq -e . automations.json >/dev/null || { echo "automations.json is not valid JSON."; exit 1; }
  aws ssm put-parameter --name /home-agent/deploy/automations-json --type SecureString --overwrite \
    --value file://automations.json >/dev/null
  echo "   automations.json stored"
else
  echo "   no automations.json here; GitHub deploys with an empty one"
fi

echo "== 3/4 Read-only log reader"
aws iam get-user --user-name $READER >/dev/null 2>&1 || aws iam create-user --user-name $READER >/dev/null
cat > /tmp/reader-policy.json <<JSON
{ "Version": "2012-10-17", "Statement": [
  { "Sid": "ReadAgentLogs", "Effect": "Allow",
    "Action": ["logs:FilterLogEvents","logs:GetLogEvents","logs:DescribeLogStreams","logs:StartQuery","logs:StartLiveTail"],
    "Resource": ["arn:aws:logs:$REGION:$ACCT:log-group:$LOG_GROUP", "arn:aws:logs:$REGION:$ACCT:log-group:$LOG_GROUP:*"] },
  { "Sid": "QueryResults", "Effect": "Allow",
    "Action": ["logs:GetQueryResults","logs:StopQuery","logs:DescribeLogGroups"], "Resource": "*" },
  { "Sid": "DeployStatus", "Effect": "Allow",
    "Action": ["cloudformation:DescribeStacks","cloudformation:DescribeStackEvents"],
    "Resource": "$CFN:stack/$STACK/*" },
  { "Sid": "FunctionStatus", "Effect": "Allow", "Action": "lambda:GetFunctionConfiguration",
    "Resource": "arn:aws:lambda:$REGION:$ACCT:function:$FN" } ] }
JSON
aws iam put-user-policy --user-name $READER --policy-name read-agent-logs --policy-document file:///tmp/reader-policy.json

echo "== 4/4 Log retention"
aws logs put-retention-policy --log-group-name $LOG_GROUP --retention-in-days 30
echo "   $LOG_GROUP keeps 30 days"
rm -f /tmp/gha-trust.json /tmp/gha-policy.json /tmp/reader-policy.json

# the access key comes last, so nothing can fail between creating it and showing it
if [ "${1:-}" = "--new-key" ]; then
  for k in $(aws iam list-access-keys --user-name $READER --query 'AccessKeyMetadata[].AccessKeyId' --output text); do
    aws iam delete-access-key --user-name $READER --access-key-id "$k"; echo "deleted old access key ...${k: -4}"
  done
fi
KEYS=$(aws iam list-access-keys --user-name $READER --query 'length(AccessKeyMetadata)' --output text)
NEWKEY=""
if [ "$KEYS" = 0 ]; then
  NEWKEY=$(aws iam create-access-key --user-name $READER --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text)
else
  echo "$READER already has an access key; none created. For a new one: bash scripts/ci-setup.sh --new-key"
fi

echo
echo "================ DONE. Two things to copy ================"
echo "A) GitHub -> repo Settings -> Secrets and variables -> Actions -> New repository secret"
echo "     Name:  AWS_DEPLOY_ROLE_ARN"
echo "     Value: arn:aws:iam::$ACCT:role/$ROLE"
if [ -n "$NEWKEY" ]; then
  echo "B) Claude project -> Project settings -> Environment -> environment variables (not into the chat):"
  echo "     AWS_ACCESS_KEY_ID=$(echo "$NEWKEY" | cut -f1)"
  echo "     AWS_SECRET_ACCESS_KEY=$(echo "$NEWKEY" | cut -f2)"
  echo "     AWS_DEFAULT_REGION=$REGION"
  echo "   This secret is shown only now. Run 'clear' when you have copied it."
fi
