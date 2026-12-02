// ---------------------------------------------------------------- weekly check-in reminders
// Once a week, each coach who has leaders due for a check-in gets one short email listing them,
// with a link to Huddle. "Due" works the same way as the "Coming up" cards on My leaders: an
// Active leader with no check-in logged, or none in their check-in rhythm (6 weeks unless the
// People tab says otherwise).
//
// The email comes from whichever Google account turns the reminders on, so it is meant to run
// from the Huddle account, never Skyler's personal Gmail. Set REMINDER_SENDER in Script Properties
// to the Huddle account's address; nothing sends from any other account.
//
// Off until someone signed in as the Huddle account runs setupWeeklyReminders.
// Safe to run any time, from any account: previewReminders (logs what would go out, sends nothing).

var REMINDER_DEFAULT_RHYTHM_WEEKS = 6;
var REMINDER_SOON_SHARE = 0.75; // "coming up" once 3/4 of the rhythm has passed, same as the app
var REMINDER_DAY = ScriptApp.WeekDay.MONDAY;
var REMINDER_HOUR = 8; // 8 AM in the script's time zone (America/Los_Angeles)
var REMINDER_FROM_NAME = 'Huddle';
var REMINDER_APP_URL = 'https://skylerstearns.github.io/huddle/';

/** Run from the editor: logs every email that would go out this week. Sends nothing. */
function previewReminders() {
  var emails = buildReminders_();
  if (!emails.length) { Logger.log('No coach has a leader due for a check-in this week, so nothing would go out.'); return; }
  emails.forEach(function (m) {
    Logger.log('To: ' + m.to + '\nSubject: ' + m.subject + '\n\n' + m.text + '\n────────');
  });
  Logger.log(emails.length + ' email(s) would go out.');
}

/** Run from the editor as the Huddle account: sends one sample reminder to the Huddle account only. */
function sendTestReminder() {
  var sender = reminderSender_();
  var m = buildReminders_()[0] || sampleReminder_();
  MailApp.sendEmail({
    to: sender, name: REMINDER_FROM_NAME, subject: '[Test] ' + m.subject,
    body: '(Test: this one was meant for ' + m.to + ')\n\n' + m.text, htmlBody: m.html,
  });
  Logger.log('Sent a test to ' + sender + '. Nobody else got anything.');
}

/** Run once from the editor, signed in as the Huddle account. Turns the weekly email on. */
function setupWeeklyReminders() {
  reminderSender_();
  clearReminderTriggers_();
  ScriptApp.newTrigger('sendWeeklyReminders').timeBased().onWeekDay(REMINDER_DAY).atHour(REMINDER_HOUR).create();
  Logger.log('Weekly reminders are on: Mondays around ' + REMINDER_HOUR + ' AM, from ' + reminderSender_() + '.');
}

/** Run from the editor (as the Huddle account) to turn the weekly email off. */
function stopWeeklyReminders() {
  var n = clearReminderTriggers_();
  Logger.log(n ? 'Weekly reminders are off.' : 'Weekly reminders were not on for this account.');
}

/** What the weekly timer runs. */
function sendWeeklyReminders() {
  reminderSender_();
  var emails = buildReminders_();
  var room = MailApp.getRemainingDailyQuota();
  if (emails.length > room) Logger.log('Only ' + room + ' emails left in today\'s Gmail limit; ' + (emails.length - room) + ' coaches will miss this week.');
  emails.slice(0, room).forEach(function (m) {
    MailApp.sendEmail({ to: m.to, name: REMINDER_FROM_NAME, subject: m.subject, body: m.text, htmlBody: m.html });
  });
  Logger.log('Sent ' + Math.min(emails.length, room) + ' reminder(s).');
}

// ---------------------------------------------------------------- helpers
/** The Huddle account's address. Stops if REMINDER_SENDER isn't set or this isn't that account. */
function reminderSender_() {
  var want = prop_('REMINDER_SENDER').trim().toLowerCase();
  if (!want) throw new Error('Set REMINDER_SENDER in Script Properties to the Huddle account\'s email first.');
  var me = (Session.getEffectiveUser().getEmail() || '').toLowerCase();
  if (me !== want) throw new Error('Reminders only send from ' + want + '. You are signed in as ' + (me || 'an unknown account') + '. Switch accounts and run this again.');
  return want;
}

function clearReminderTriggers_() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendWeeklyReminders') { ScriptApp.deleteTrigger(t); n++; }
  });
  return n;
}

function reminderDaysSince_(date, today) {
  var a = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10));
  var b = Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10));
  return Math.round((b - a) / 86400000);
}

/** One email per coach (or senior coach) who has at least one leader due for a check-in. */
function buildReminders_() {
  var today = Utilities.formatDate(new Date(), ss_().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  var people = {};
  read_('people').forEach(function (p) { people[p.id] = p; });
  var lastTouch = {};
  read_('touchPoints').forEach(function (t) {
    if (t.leader && t.date && (!lastTouch[t.leader] || t.date > lastTouch[t.leader])) lastTouch[t.leader] = t.date;
  });
  var byCoach = {};
  read_('assignments').forEach(function (a) {
    if (a.end) return;
    var leader = people[a.leader];
    if (!leader || leader.status !== 'Active') return;
    (byCoach[a.coach] = byCoach[a.coach] || []).push(leader);
  });

  var out = [];
  Object.keys(byCoach).forEach(function (coachId) {
    var coach = people[coachId];
    if (!coach || coach.status !== 'Active' || !(coach.role === 'Coach' || coach.role === 'Senior Coach')) return;
    var to = String(coach.email || '').trim();
    if (!to) { Logger.log('Skipped ' + coach.first + ' ' + coach.last + ': no email in People.'); return; }
    var due = [], soon = [];
    byCoach[coachId].forEach(function (l) {
      var rhythm = (l.rhythmWeeks || REMINDER_DEFAULT_RHYTHM_WEEKS) * 7;
      var last = lastTouch[l.id];
      var days = last ? reminderDaysSince_(last, today) : null;
      var item = { name: (l.first + ' ' + l.last).trim(), days: days };
      if (days === null || days >= rhythm) due.push(item);
      else if (days >= rhythm * REMINDER_SOON_SHARE) soon.push(item);
    });
    if (!due.length) return;
    due.sort(function (a, b) { return (b.days === null ? 1e9 : b.days) - (a.days === null ? 1e9 : a.days); });
    out.push(reminderEmail_(coach, to, due, soon));
  });
  return out;
}

function reminderAgo_(days) {
  if (days === null) return 'no check-in logged yet';
  if (days < 14) return 'last check-in ' + days + ' days ago';
  if (days < 60) return 'last check-in ' + Math.round(days / 7) + ' weeks ago';
  return 'last check-in ' + Math.round(days / 30) + ' months ago';
}

function reminderEmail_(coach, to, due, soon) {
  var n = due.length;
  var subject = n === 1 ? 'Time to check in with ' + due[0].name : n + ' leaders to check in with this week';
  var lines = ['Hi ' + coach.first + ',', '', n === 1 ? 'It\'s been a while since you connected with this leader:' : 'It\'s been a while since you connected with these leaders:', ''];
  due.forEach(function (d) { lines.push('• ' + d.name + ': ' + reminderAgo_(d.days)); });
  if (soon.length) {
    lines.push('', 'Coming up soon:');
    soon.forEach(function (d) { lines.push('• ' + d.name + ': ' + reminderAgo_(d.days)); });
  }
  lines.push('', 'A quick text or call counts. Log it in Huddle so your senior coach and staff can see it:', REMINDER_APP_URL,
    '', 'Huddle sends this every Monday when someone on your list is due.');
  var text = lines.join('\n');
  var esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
  var li = function (d) { return '<li><strong>' + esc(d.name) + '</strong>: ' + esc(reminderAgo_(d.days)) + '</li>'; };
  var html = '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#222">' +
    '<p>Hi ' + esc(coach.first) + ',</p>' +
    '<p>' + (n === 1 ? 'It\'s been a while since you connected with this leader:' : 'It\'s been a while since you connected with these leaders:') + '</p>' +
    '<ul>' + due.map(li).join('') + '</ul>' +
    (soon.length ? '<p>Coming up soon:</p><ul>' + soon.map(li).join('') + '</ul>' : '') +
    '<p>A quick text or call counts. Log it in Huddle so your senior coach and staff can see it.</p>' +
    '<p><a href="' + REMINDER_APP_URL + '" style="display:inline-block;padding:10px 16px;background:#2f6f5e;color:#fff;border-radius:8px;text-decoration:none">Open Huddle</a></p>' +
    '<p style="color:#777;font-size:13px">Huddle sends this every Monday when someone on your list is due.</p></div>';
  return { to: to, subject: subject, text: text, html: html };
}

function sampleReminder_() {
  return reminderEmail_({ first: 'Coach' }, '(a coach)', [{ name: 'Sample Leader', days: 50 }, { name: 'Another Leader', days: null }], []);
}
