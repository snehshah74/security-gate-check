'use strict';
// What the gate check knows about security data sources. All of it is data, kept apart from the checks.
// The scope names follow each vendor's public API docs as of late 2026, but treat them as illustrative:
// check them against the vendor's current docs before relying on them in a real onboarding.

// Common schema (a small, OCSF-style subset). Each category of log source maps to one event class.
const CLASSES = {
  identity: { label: 'Authentication', required: ['time', 'user', 'src_ip', 'status'], optional: ['auth_factor', 'device', 'event_type'] },
  vpn: { label: 'Authentication', required: ['time', 'user', 'src_ip', 'status'], optional: ['auth_factor', 'device'] },
  edr: { label: 'Detection finding', required: ['time', 'device', 'severity', 'title'], optional: ['user', 'src_ip'] },
  siem: { label: 'Detection finding', required: ['time', 'title', 'severity'], optional: ['user', 'device', 'src_ip'] },
  cloud: { label: 'API activity', required: ['time', 'user', 'operation', 'src_ip', 'cloud_account'], optional: ['region', 'status'] },
  email: { label: 'Email activity', required: ['time', 'sender', 'recipient', 'verdict'], optional: ['title'] },
  firewall: { label: 'Network activity', required: ['time', 'src_ip', 'dst_ip', 'dst_port', 'action'], optional: ['user', 'device'] },
};
const CATEGORY_WORDS = [[/identity|idp|sso|directory/, 'identity'], [/vpn|remote access/, 'vpn'], [/edr|xdr|endpoint/, 'edr'], [/siem/, 'siem'],
  [/cloud|aws|azure|gcp/, 'cloud'], [/e-?mail|mail/, 'email'], [/firewall|ngfw|network/, 'firewall'], [/ticket|itsm|soar|case/, 'ticketing']];

// Known products. read = scopes the read connector needs. actions = response actions and the scope each one needs.
// map = where each common field sits in the product's events (dot paths; a.b.0.c reaches into arrays; x+y joins two fields).
const VENDORS = [
  { id: 'okta', match: /okta/i, category: 'identity', read: ['okta.logs.read', 'okta.users.read'],
    actions: { suspend_user: 'okta.users.manage', clear_sessions: 'okta.sessions.manage' },
    map: { time: 'published', user: 'actor.alternateId', src_ip: 'client.ipAddress', status: 'outcome.result', auth_factor: 'debugContext.debugData.factor', event_type: 'eventType' } },
  { id: 'entra', match: /entra|azure ad|azure active directory/i, category: 'identity', read: ['AuditLog.Read.All', 'Directory.Read.All'],
    actions: { disable_user: 'User.ReadWrite.All', revoke_sessions: 'User.RevokeSessions.All' },
    map: { time: 'createdDateTime', user: 'userPrincipalName', src_ip: 'ipAddress', status: 'status.errorCode', device: 'deviceDetail.displayName', auth_factor: 'authenticationDetails.0.authenticationMethod' } },
  { id: 'gworkspace', match: /google workspace|g ?suite/i, category: 'identity', read: ['admin.reports.audit.readonly'], actions: {},
    map: { time: 'id.time', user: 'actor.email', src_ip: 'ipAddress', status: 'events.0.name', event_type: 'id.applicationName' } },
  { id: 'crowdstrike', match: /crowdstrike|falcon/i, category: 'edr', read: ['Alerts: Read', 'Hosts: Read'],
    actions: { contain_host: 'Hosts: Write' },
    map: { time: 'created_timestamp', device: 'device.hostname', severity: 'severity_name', title: 'display_name', user: 'user_name', src_ip: 'device.local_ip' } },
  { id: 'sentinelone', match: /sentinel ?one/i, category: 'edr', read: ['Viewer'], actions: { isolate_host: 'IR Team' },
    map: { time: 'createdAt', device: 'agentRealtimeInfo.agentComputerName', severity: 'threatInfo.confidenceLevel', title: 'threatInfo.threatName' } },
  { id: 'cloudtrail', match: /cloudtrail|\baws\b/i, category: 'cloud', read: ['s3:GetObject', 'sqs:ReceiveMessage', 'sqs:DeleteMessage'], actions: {},
    map: { time: 'eventTime', user: 'userIdentity.arn', operation: 'eventName', src_ip: 'sourceIPAddress', cloud_account: 'recipientAccountId', region: 'awsRegion', status: 'errorCode' } },
  { id: 'defender_o365', match: /defender for office|office 365|microsoft 365/i, category: 'email', read: ['SecurityAlert.Read.All', 'ThreatHunting.Read.All'], actions: {},
    map: { time: 'Timestamp', sender: 'SenderFromAddress', recipient: 'RecipientEmailAddress', verdict: 'DeliveryAction', title: 'Subject' } },
  { id: 'fortigate', match: /fortigate|fortinet/i, category: 'firewall', read: [], actions: {}, format: 'kv',
    map: { time: 'date+time', src_ip: 'srcip', dst_ip: 'dstip', dst_port: 'dstport', action: 'action', device: 'devname', user: 'user' } },
  { id: 'splunk', match: /splunk/i, category: 'siem', read: ['search'], actions: {},
    map: { time: '_time', title: 'search_name', severity: 'urgency', user: 'user', device: 'dest', src_ip: 'src' } },
  { id: 'sentinel', match: /microsoft sentinel|azure sentinel/i, category: 'siem', read: ['Microsoft Sentinel Reader'], actions: {},
    map: { time: 'TimeGenerated', title: 'AlertName', severity: 'AlertSeverity', device: 'CompromisedEntity' } },
  { id: 'servicenow', match: /servicenow/i, category: 'ticketing', read: [], actions: { create_ticket: 'itil' } },
  { id: 'jira', match: /jira/i, category: 'ticketing', read: [], actions: { create_ticket: 'Create issues' } },
];
const ACTION_LABEL = { suspend_user: 'suspend a user', clear_sessions: 'clear a user\'s sessions', disable_user: 'disable a user', revoke_sessions: 'revoke a user\'s sessions',
  contain_host: 'contain a host', isolate_host: 'isolate a host', create_ticket: 'open a ticket' };

// Detection use cases a kickoff note can ask for. Each needs a ready source of one of these categories with these fields mapped.
const USE_CASES = [
  { id: 'mfa_fatigue', label: 'MFA push fatigue', categories: ['identity'], fields: ['time', 'user', 'auth_factor', 'status'], words: /mfa (push )?fatigue|push (bombing|spam)/i },
  { id: 'impossible_travel', label: 'Impossible travel and risky sign-ins', categories: ['identity', 'vpn'], fields: ['time', 'user', 'src_ip', 'status'], words: /impossible travel|risky sign/i },
  { id: 'brute_force', label: 'Password spraying and brute force', categories: ['identity', 'vpn'], fields: ['time', 'user', 'src_ip', 'status'], words: /brute ?force|password spray/i },
  { id: 'endpoint_malware', label: 'Malware and ransomware on endpoints', categories: ['edr'], fields: ['time', 'device', 'severity', 'title'], words: /ransomware|malware/i },
  { id: 'cloud_privilege', label: 'Risky cloud console and IAM changes', categories: ['cloud'], fields: ['time', 'user', 'operation', 'cloud_account'], words: /iam change|root (account|login)|console login/i },
  { id: 'phishing', label: 'Phishing and malicious email', categories: ['email'], fields: ['time', 'sender', 'recipient', 'verdict'], words: /phish/i },
  { id: 'network_c2', label: 'Outbound traffic to command-and-control hosts', categories: ['firewall'], fields: ['time', 'src_ip', 'dst_ip', 'dst_port', 'action'], words: /\bc2\b|command.and.control|beacon/i },
  { id: 'siem_alerts', label: 'Triage of the existing SIEM\'s alerts', categories: ['siem'], fields: ['time', 'title', 'severity'], words: /(siem|splunk|sentinel|qradar) alerts/i },
];
const CONTEXT_TYPES = { vip: 'VIP user', service_account: 'Service account', critical_asset: 'Critical asset' };

module.exports = { CLASSES, CATEGORY_WORDS, VENDORS, ACTION_LABEL, USE_CASES, CONTEXT_TYPES };
