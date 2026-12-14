'use strict';
// A made-up customer, Harborline Logistics, a week before its Stage 1 gate. No real company, person or log.
// IP addresses come from the documentation ranges (192.0.2.x, 198.51.100.x, 203.0.113.x) and private ranges.

const AS_OF = '2026-12-12T12:00:00Z';

const INVENTORY = `source_id,product,category,connection,auth,scopes_granted,expected_per_day,observed_last_24h,owner
okta,Okta Workforce Identity,identity,API,OAuth service app,okta.logs.read,120000,118400,Jen Alvarez (IAM)
entra,Microsoft Entra ID,identity,API,App registration,AuditLog.Read.All;Directory.Read.All,90000,87250,Jen Alvarez (IAM)
crowdstrike,CrowdStrike Falcon,edr,API,API client,Alerts: Read;Hosts: Read,400,388,Sam Okafor (Endpoint)
cloudtrail,AWS CloudTrail,cloud,S3 + SQS,IAM role,s3:GetObject;sqs:ReceiveMessage;sqs:DeleteMessage,180000,41300,Rafael Ortiz (Cloud)
m365,Microsoft Defender for Office 365,email,API,App registration,SecurityAlert.Read.All;ThreatHunting.Read.All,25000,24100,Jen Alvarez (IAM)
fortigate,FortiGate firewalls,firewall,Syslog,None (syslog over TLS),,2000000,1910000,Kim Tran (Network)
vpn,Harborline VPN gateway (in-house),vpn,Webhook,Shared secret,,15000,14820,Kim Tran (Network)
splunk,Splunk Enterprise,siem,API,Pending,,3000,0,Dev Patel (SOC)
gworkspace,Google Workspace,identity,API,Service account,admin.reports.audit.readonly,8000,7900,Jen Alvarez (IAM)
servicenow,ServiceNow,ticketing,API,Integration user,itil,,,Dev Patel (SOC)
`;

const NOTES = `Stage 1 gate is Dec 19. Every log source should be flowing before the parallel run starts.
Top priority is catching MFA push fatigue on Okta. We had two incidents in October.
Flag impossible travel for anyone signing in through Entra or the VPN.
Ransomware alerts from CrowdStrike should auto-contain the host when severity is Critical.
Suspend the Okta account when an analyst confirms an MFA fatigue attack.
We run three AWS accounts: prod, staging and shared-services. All three need to be covered.
VIP users: Dana Whitfield (CFO, dana.whitfield@harborline.example) and Marco Reyes (CEO, marco.reyes@harborline.example).
Service accounts that should never sign in interactively: svc-backup and svc-etl.
Critical assets: domain controllers HL-DC01 and HL-DC02, payroll server HL-PAY01.
Phishing reports should open a ServiceNow incident in the SOC queue.
Firewall: watch for outbound traffic to known command-and-control addresses.
Keep the legacy Splunk alerts coming in until cutover. Dev's team owns the token.
Not sure if we need DLP alerts from Microsoft Purview, can discuss later.
`;

// Builds the sample events. Deterministic, so tests and the page always see the same data.
function buildSamples() {
  const out = [], base = Date.parse('2026-12-12T08:00:00Z');
  const iso = (m) => new Date(base + m * 60000).toISOString().replace('.000', '');
  const add = (o) => out.push(JSON.stringify(o));
  const D = 'harborline.example';
  // Okta: an MFA push storm on tom.becker, plus normal sign-ins.
  const okta = [[5, 'priya.n', '203.0.113.21', 'SUCCESS', 'user.authentication.auth_via_mfa'], [40, 'tom.becker', '198.51.100.77', 'FAILURE', 'system.push.send_factor_verify_push'],
    [41, 'tom.becker', '198.51.100.77', 'FAILURE', 'system.push.send_factor_verify_push'], [42, 'tom.becker', '198.51.100.77', 'FAILURE', 'system.push.send_factor_verify_push'],
    [44, 'tom.becker', '198.51.100.77', 'SUCCESS', 'user.authentication.auth_via_mfa'], [90, 'dana.whitfield', '203.0.113.40', 'SUCCESS', 'user.authentication.auth_via_mfa'],
    [150, 'li.wei', '203.0.113.88', 'SUCCESS', 'user.authentication.auth_via_mfa'], [200, 'priya.n', '203.0.113.21', 'SUCCESS', 'user.authentication.auth_via_mfa']];
  okta.forEach(([m, u, ip, r, t]) => add({ _source: 'okta', _received: iso(m + 1), published: iso(m), eventType: t, actor: { alternateId: u + '@' + D }, client: { ipAddress: ip }, outcome: { result: r }, debugContext: { debugData: { factor: 'OKTA_VERIFY_PUSH' } } }));
  // Entra: one sign-in from a far-away address shortly after a local one.
  const entra = [[10, 'marco.reyes', '203.0.113.15', 0, 'HL-LT-0101', 'Microsoft Authenticator'], [70, 'marco.reyes', '192.0.2.200', 0, 'Unknown', 'Microsoft Authenticator'],
    [30, 'svc-backup', '10.20.1.5', 0, 'HL-BKP01', 'Password'], [95, 'priya.n', '203.0.113.21', 50126, 'HL-LT-0333', 'Password'],
    [120, 'tom.becker', '203.0.113.60', 0, 'HL-LT-0423', 'Microsoft Authenticator'], [180, 'li.wei', '203.0.113.88', 0, 'HL-LT-0512', 'Microsoft Authenticator']];
  entra.forEach(([m, u, ip, code, dev, meth]) => add({ _source: 'entra', _received: iso(m + 3), createdDateTime: iso(m), userPrincipalName: u + '@' + D, ipAddress: ip, status: { errorCode: code }, deviceDetail: { displayName: dev }, authenticationDetails: [{ authenticationMethod: meth }] }));
  // CrowdStrike alerts.
  const cs = [[20, 'HL-LT-0423', 'High', 'Suspicious PowerShell', 'tom.becker', '10.20.4.23'], [65, 'HL-PAY01', 'Critical', 'Ransomware', 'svc-backup', '10.20.9.11'],
    [66, 'HL-DC01', 'Critical', 'Credential dumping', 'svc-backup', '10.20.0.10'], [140, 'HL-LT-0512', 'Medium', 'Adware', 'li.wei', '10.20.4.51'], [210, 'HL-LT-0333', 'Low', 'Potentially unwanted program', 'priya.n', '10.20.4.33']];
  cs.forEach(([m, h, s, t, u, ip]) => add({ _source: 'crowdstrike', _received: iso(m + 2), created_timestamp: iso(m), severity_name: s, display_name: t, user_name: u, device: { hostname: h, local_ip: ip } }));
  // CloudTrail: only the prod account and one region show up.
  const ct = [[15, 'li.wei', 'ConsoleLogin'], [16, 'li.wei', 'CreateAccessKey'], [60, 'rafael.ortiz', 'PutBucketPolicy'], [61, 'rafael.ortiz', 'GetObject'],
    [130, 'li.wei', 'AttachUserPolicy'], [170, 'ci-deploy', 'UpdateFunctionCode']];
  ct.forEach(([m, u, e], i) => add({ _source: 'cloudtrail', _received: iso(m + 6), eventTime: iso(m), eventName: e, userIdentity: { arn: 'arn:aws:iam::111122223333:user/' + u }, sourceIPAddress: i % 2 ? '198.51.100.9' : '203.0.113.88', recipientAccountId: '111122223333', awsRegion: 'us-east-1' }));
  // Defender for Office 365 email events.
  const em = [[12, 'billing@paymnt-portal.example', 'dana.whitfield', 'Invoice overdue', 'Blocked'], [33, 'news@vendor.example', 'priya.n', 'December update', 'Delivered'],
    [58, 'hr@harb0rline.example', 'marco.reyes', 'Benefits change', 'Junked'], [101, 'ops@carrier.example', 'li.wei', 'Pickup schedule', 'Delivered'], [160, 'it-support@login-check.example', 'tom.becker', 'Verify your account', 'Blocked']];
  em.forEach(([m, s, r, sub, a]) => add({ _source: 'm365', _received: iso(m + 4), Timestamp: iso(m), SenderFromAddress: s, RecipientEmailAddress: r + '@' + D, Subject: sub, DeliveryAction: a }));
  // FortiGate syslog: local time with no zone, and two lines cut short in transit.
  const fw = [['03:14:07', '10.20.4.23', '185.220.101.4', 443, 'deny'], ['03:15:40', '10.20.4.23', '185.220.101.4', 443, 'deny'], ['03:20:02', '10.20.0.10', '198.51.100.31', 53, 'accept'],
    ['03:41:19', '10.20.9.11', '203.0.113.200', 8443, 'deny'], ['04:02:55', '10.20.4.51', '198.51.100.44', 443, 'accept'], ['04:30:10', '10.20.4.33', '192.0.2.10', 80, 'accept'],
    ['05:12:31', '10.20.4.23', '185.220.101.4', 443, 'deny'], ['05:40:00', '10.20.0.11', '198.51.100.31', 53, 'accept']];
  fw.forEach(([t, s, d, p, a], i) => add({ _source: 'fortigate', _received: iso(30 * i + 2), raw: 'date=2026-12-12 time=' + t + ' devname="HL-FW01" type="traffic" srcip=' + s + ' dstip=' + d + ' dstport=' + p + ' action="' + a + '"' }));
  add({ _source: 'fortigate', _received: iso(250), raw: 'date=2026-12-12 time=05:5' });
  add({ _source: 'fortigate', _received: iso(251), raw: 'date=2026' });
  // In-house VPN: its own field names, epoch milliseconds.
  const vpn = [[8, 'priya.n', '203.0.113.21', 'accept'], [25, 'tom.becker', '198.51.100.77', 'reject'], [26, 'tom.becker', '198.51.100.77', 'reject'],
    [27, 'tom.becker', '198.51.100.77', 'reject'], [72, 'marco.reyes', '192.0.2.201', 'accept'], [190, 'li.wei', '203.0.113.88', 'accept']];
  vpn.forEach(([m, u, ip, r]) => add({ _source: 'vpn', _received: iso(m + 1), ts_epoch_ms: base + m * 60000, acct: 'HARBORLINE\\' + u, client_addr: ip, result: r, gw: 'HL-VPN01', mfa: 'totp' }));
  // Google Workspace login audit: arrives hours late.
  const gw = [[0, 'priya.n', 'login_success'], [35, 'tom.becker', 'login_failure'], [80, 'dana.whitfield', 'login_success'], [110, 'li.wei', 'login_success'], [125, 'marco.reyes', 'login_success']];
  gw.forEach(([m, u, ev], i) => add({ _source: 'gworkspace', _received: iso(m + 205 + i * 7), id: { time: iso(m), applicationName: 'login' }, actor: { email: u + '@' + D }, ipAddress: '203.0.113.' + (30 + i), events: [{ name: ev }] }));
  return out.join('\n') + '\n';
}
const SAMPLES = buildSamples();

// A stored reading of NOTES in the shape the agent submits, so the page shows the full result with no model key.
const READING = {
  gate_date: { date: '2026-12-19', line: 1 },
  mappings: [
    { source: 'vpn', field: 'time', path: 'ts_epoch_ms' }, { source: 'vpn', field: 'user', path: 'acct' }, { source: 'vpn', field: 'src_ip', path: 'client_addr' },
    { source: 'vpn', field: 'status', path: 'result' }, { source: 'vpn', field: 'device', path: 'gw' }, { source: 'vpn', field: 'auth_factor', path: 'mfa' },
  ],
  use_cases: [
    { use_case: 'mfa_fatigue', sources: ['okta'], line: 2 }, { use_case: 'impossible_travel', sources: ['entra', 'vpn'], line: 3 },
    { use_case: 'endpoint_malware', sources: ['crowdstrike'], line: 4 }, { use_case: 'phishing', sources: ['m365'], line: 10 },
    { use_case: 'network_c2', sources: ['fortigate'], line: 11 }, { use_case: 'siem_alerts', sources: ['splunk'], line: 12 },
  ],
  response: [{ source: 'crowdstrike', action: 'contain_host', line: 4 }, { source: 'okta', action: 'suspend_user', line: 5 }, { source: 'servicenow', action: 'create_ticket', line: 10 }],
  context: [
    { type: 'vip', value: 'dana.whitfield@harborline.example', line: 7 }, { type: 'vip', value: 'marco.reyes@harborline.example', line: 7 },
    { type: 'service_account', value: 'svc-backup', line: 8 }, { type: 'service_account', value: 'svc-etl', line: 8 },
    { type: 'critical_asset', value: 'HL-DC01', line: 9 }, { type: 'critical_asset', value: 'HL-DC02', line: 9 }, { type: 'critical_asset', value: 'HL-PAY01', line: 9 },
  ],
  assumptions: [{ text: 'The in-house VPN field "result" means accept or reject of the whole session, including MFA.', line: 3 }],
  questions: [
    { question: 'The CloudTrail samples only show account 111122223333 in us-east-1. Can you connect staging and shared-services, and any other regions in use?', line: 6 },
    { question: 'Microsoft Purview is not in the source list. Should DLP alerts be part of this rollout or a later wave?', line: 13 },
  ],
  summary: 'The notes ask for six detections, three response actions and seven context entries; the VPN needed a custom field mapping.',
};

module.exports = { AS_OF, INVENTORY, NOTES, SAMPLES, READING };
