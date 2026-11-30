const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const mentionCode = fs.readFileSync('code.js', 'utf8');
const dashboardCode = fs.readFileSync('dashboard/code.js', 'utf8');
const operator = 'operator@example.test';
const firstLearner = 'first@example.test';
const secondLearner = 'second@example.test';
const optionalLearner = 'optional@example.test';
const missingLearner = 'missing@example.test';
const removedLearner = 'removed@example.test';
const excludedLearner = 'excluded@example.test';
const legacyCourseId = 'legacy-isms-training';
const mentionHeaders = ['時間戳記', '操作者', '課程名稱', '範本類型', '寄送方式',
  '篩選條件', '收件人數/組數', '成功發送數', '失敗數'];
const dashboardHeaders = ['時間戳記', '操作者信箱', '課程名稱', '範本類型', '寄送方式',
  '組織類型', '層級', '組別代碼', '包含下層', '狀態篩選', '人員狀態篩選',
  '主旨', '收件人數', '成功數', '略過數'];

function spreadsheet(tabs, beforeAppend = () => {}) {
  return {
    getSheetByName(name) {
      const rows = tabs[name];
      if (!rows) return null;
      const width = () => Math.max(0, ...rows.map(row => row.length));
      const getRange = (start, column, height, columns) => {
        const read = () => Array.from({ length: height }, (_, offset) =>
          Array.from({ length: columns }, (_, index) => rows[start + offset - 1]?.[column + index - 1] ?? ''));
        return {
          getValues: read,
          getDisplayValues: () => read().map(row => row.map(String)),
          setValues(values) {
            values.forEach((cells, offset) => {
              rows[start + offset - 1] ??= [];
              cells.forEach((cell, index) => { rows[start + offset - 1][column + index - 1] = cell; });
            });
          },
          setValue(value) { this.setValues([[value]]); }
        };
      };
      return {
        getLastRow: () => rows.length,
        getLastColumn: width,
        getRange,
        getDataRange: () => getRange(1, 1, rows.length, width()),
        appendRow(row) {
          beforeAppend(name);
          rows.push([...row]);
        }
      };
    },
    insertSheet(name) {
      tabs[name] = [];
      return this.getSheetByName(name);
    }
  };
}

function publishedRows(courseId, title, required, settings = {}) {
  const { revision = 1, publishedRevision = revision, watchMinutes = 10, passingScore = 80 } = settings;
  const metadata = { courseId, title, revision, publishedRevision, watchMinutes, passingScore };
  return [[courseId, revision, JSON.stringify(metadata), ''],
    ...required.map(email => [courseId, revision, '', JSON.stringify({ email, initial: true, required: true })])];
}

function progress(courseId, email, seconds) {
  return [courseId, email, 'AAAAAAAAAAA', seconds, seconds, '2026-11-30T01:00:00.000Z'];
}

function assessment(courseId, email, score, passed, day = 28) {
  return [courseId, email, courseId + email + day, 'submitted',
    JSON.stringify({ score, passed, date: '2026-11-' + day + 'T01:01:00.000Z' })];
}

function fixture(logHeaders = mentionHeaders) {
  const initialLog = Array.from({ length: logHeaders.length }, (_, index) => '舊列 ' + index);
  const trainingTabs = {
    課程草稿版本: [['課程ID', '版本', '課程設定', '題目'],
      ...publishedRows('a', '甲課', [firstLearner]),
      ...publishedRows('b', '乙課', [firstLearner, secondLearner, missingLearner, removedLearner, excludedLearner],
        { watchMinutes: 12, passingScore: 95 }),
      ...publishedRows('b', '乙課未發布的新草稿', [firstLearner, secondLearner, missingLearner, excludedLearner],
        { revision: 2, publishedRevision: 1, watchMinutes: 120, passingScore: 100 }),
      ...publishedRows('untouched', '尚無人開始', [firstLearner, missingLearner]),
      ...publishedRows('elective', '選修課', []),
      ...publishedRows('draft', '未發布課', [firstLearner], { publishedRevision: 0 })],
    逐課觀看進度: [['課程ID', 'Email', '影片', '秒數', '位置', '時間'],
      progress('a', firstLearner, 601),
      progress('b', secondLearner, 730),
      progress('b', optionalLearner, 730)],
    逐課評量紀錄: [['課程ID', 'Email', '測驗', '事件', '摘要'],
      assessment('a', firstLearner, 90, true),
      assessment('b', secondLearner, 100, true),
      assessment('b', secondLearner, 90, false, 29),
      assessment('b', optionalLearner, 95, true),
      assessment('elective', optionalLearner, 98, true)],
    通知紀錄: [logHeaders.slice(), initialLog.slice()]
  };
  const masterTabs = {
    人員主檔: [['信箱', '姓名', '狀態', '', '', '', '', '位置'],
      [operator, '操作者', '在勤'],
      [firstLearner, '學員甲', '在勤'],
      [secondLearner, '學員乙', '在勤'],
      [optionalLearner, '選修員', '在勤'],
      [removedLearner, '移除者', '在勤'],
      [excludedLearner, '育嬰假員', '育嬰假']],
    人員職務配置: [['信箱', '姓名', '單位代碼', '單位', '職稱', '主管信箱', '主管姓名', '主兼'],
      [firstLearner, '學員甲', 'GRP-CO-TEAM', '甲組', '學員', optionalLearner, '選修員', '主職'],
      [secondLearner, '學員乙', 'GRP-CO-TEAM', '甲組', '學員', optionalLearner, '選修員', '主職'],
      [optionalLearner, '選修員', 'GRP-CO-TEAM', '甲組', '組長', '', '', '主職'],
      [removedLearner, '移除者', 'GRP-CO-TEAM', '甲組', '學員', '', '', '主職'],
      [excludedLearner, '育嬰假員', 'GRP-CO-TEAM', '甲組', '學員', '', '', '主職']],
    組織架構樹: [['類型', '層級', '代碼', '名稱', '別名', '父代碼', '主管信箱', '主管姓名'],
      ['行政', 5, 'GRP-CO-TEAM', '甲組', '', '', optionalLearner, '選修員']]
  };
  const failure = { enabled: false, logging: false };
  const training = spreadsheet(trainingTabs, (name) => {
    if (failure.logging && name === '通知紀錄') throw new Error('synthetic log failure');
  });
  const master = spreadsheet(masterTabs);
  const mails = [];
  const principal = { email: operator };
  const makeApp = (code) => {
    const env = {
      console: { error() {}, log() {}, warn() {} },
      ENV: { MASTER_SHEET_ID: 'master', TRAINING_SHEET_ID: 'training',
        TRAINING_COURSE_URL: 'https://script.google.com/macros/s/fake/exec' },
      Session: { getActiveUser: () => ({ getEmail: () => principal.email }) },
      PropertiesService: { getScriptProperties: () => ({
        getProperty: (key) => key.startsWith('DASHBOARD_') ? operator : ''
      }) },
      ScriptApp: { getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/fake/exec' }) },
      SpreadsheetApp: {
        getActiveSpreadsheet: () => training,
        openById: (id) => id === 'master' ? master : training,
        flush() {}
      },
      LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
      Utilities: { formatDate: () => '2026/11/30 09:01:00' },
      MailApp: {
        getRemainingDailyQuota: () => 10000,
        sendEmail(message) {
          if (failure.enabled) throw new Error('synthetic failure');
          mails.push(message);
        }
      }
    };
    const context = vm.createContext(env);
    vm.runInContext(code, context);
    return (name, ...args) => JSON.parse(JSON.stringify(context[name](...args)));
  };
  return {
    trainingTabs, initialLog, mails, failure,
    mention: makeApp(mentionCode), dashboard: makeApp(dashboardCode),
    as(email) { principal.email = email; }
  };
}

function reminder(courseId, extras = {}) {
  return { courseId, templateType: 'org_group_reminder', deliveryMode: 'group',
    excludeParentalLeave: true, target: { orgType: '行政' },
    template: {
      subject: '{{課程名稱}}',
      htmlBody: '<a href="{{上課網址}}">前往上課</a> {{未完成清單}}'
    }, ...extras };
}

test('current required rates and voluntary completions agree in mention and dashboard', () => {
  const f = fixture();
  for (const [call, rpc] of [[f.mention, 'getTrainingReportExportData'], [f.dashboard, 'getTrainingDashboardData']]) {
    const data = call(rpc, { courseId: 'b' });
    assert.equal(data.success, true);
    assert.equal(data.courseId, 'b');
    assert.equal(data.courseTitle, '乙課');
    assert.equal(data.requiredWatchSeconds, 720);
    assert.equal(data.kpis.total, 4);
    assert.equal(data.kpis.completed, 1);
    assert.equal(data.kpis.completionRate, 25);
    assert.equal(data.kpis.optionalCompleted, 1);
    const rows = Object.fromEntries(data.learners.map(learner => [learner.email, learner]));
    assert.equal(rows[firstLearner].status, 'not_started', 'completion of 甲課 does not fulfill 乙課');
    assert.equal(rows[secondLearner].latestResult, '未通過');
    assert.equal(rows[secondLearner].status, 'completed', 'a later lower score cannot revoke completion');
    assert.equal(rows[optionalLearner].required, false);
    assert.equal(rows[missingLearner].status, 'not_started');
    assert.equal(rows[removedLearner], undefined);
  }
});

test('zero activity and zero required learners have distinct published reports', () => {
  const f = fixture();
  for (const [call, rpc] of [[f.mention, 'getTrainingReportExportData'], [f.dashboard, 'getTrainingDashboardData']]) {
    const untouched = call(rpc, { courseId: 'untouched' });
    assert.equal(untouched.kpis.notStarted, 2);
    assert.equal(untouched.learners.length, 2);
    const elective = call(rpc, { courseId: 'elective' });
    assert.equal(elective.kpis.total, 0);
    assert.equal(elective.kpis.completionRate, null);
    assert.equal(elective.kpis.optionalCompleted, 1);
  }
});

test('published course selections omit drafts and invalid course IDs fail closed on every entry point', () => {
  const f = fixture();
  for (const [call, rpc] of [[f.mention, 'getMentionInitialData'], [f.dashboard, 'getTrainingDashboardBootstrap']]) {
    const data = call(rpc);
    assert.equal(data.success, true);
    assert.deepEqual(data.courses.map(course => course.courseId).sort(),
      [legacyCourseId, 'a', 'b', 'elective', 'untouched'].sort());
  }
  for (const [call, rpcs] of [
    [f.mention, ['getMentionInitialData', 'getTrainingReportExportData', 'previewMentionNotification', 'executeMentionNotification']],
    [f.dashboard, ['getTrainingNotificationBootstrap', 'getTrainingDashboardData', 'previewTrainingNotification', 'sendTrainingNotification']]
  ]) {
    for (const rpc of rpcs) {
      assert.equal(call(rpc, reminder('draft')).success, false, rpc);
      assert.equal(call(rpc, reminder('unknown')).success, false, rpc);
    }
  }
  f.as('unauthorized@example.test');
  assert.equal(f.mention('getMentionInitialData', { courseId: 'b' }).success, false);
  assert.equal(f.dashboard('getTrainingDashboardData', { courseId: 'b' }).success, false);
  assert.equal(f.mails.length, 0);
});

test('new-course reminders target current unfinished required learners and recalculate at send', () => {
  for (const [project, previewRpc, sendRpc, headers] of [
    ['mention', 'previewMentionNotification', 'executeMentionNotification', dashboardHeaders],
    ['dashboard', 'previewTrainingNotification', 'sendTrainingNotification', mentionHeaders]
  ]) {
    const f = fixture(headers);
    const payload = reminder('b', { deliveryMode: project === 'dashboard' ? 'direct' : 'group' });
    const preview = f[project](previewRpc, payload);
    assert.equal(preview.success, true);
    assert.equal(preview.courseId, 'b');
    assert.equal(preview.unsendableCount, 2);
    assert.equal(preview.groups.length, 1);
    const group = preview.groups[0];
    assert.deepEqual(group.toEmails || group.toMembers.map(member => member.email), [firstLearner]);
    assert.deepEqual(group.ccEmails || group.ccMembers.map(member => member.email), [optionalLearner],
      'authorized supervisors remain CC recipients regardless of their own training status');
    assert.match(group.htmlBody, /courseId=b/);
    assert.doesNotMatch(group.htmlBody, /auth=/);
    assert.doesNotMatch(group.htmlBody, /選修員|移除者|學員乙/);

    f.trainingTabs.逐課評量紀錄.push(assessment('b', firstLearner, 95, true));
    f[project](sendRpc, payload);
    assert.equal(f.mails.length, 0, 'completed after preview must not be reminded');

    f.trainingTabs.逐課評量紀錄.pop();
    f.failure.enabled = true;
    f[project](sendRpc, payload);
    const log = f.trainingTabs.通知紀錄;
    assert.deepEqual(log[0].slice(0, headers.length), headers);
    assert.deepEqual(log[1], f.initialLog);
    const written = Object.fromEntries(log[0].map((header, index) => [header, log.at(-1)[index]]));
    assert.equal(written.課程ID, 'b');
    assert.equal(written.課程名稱, '乙課');
    assert.equal(written.失敗數, 1);
    assert.notEqual(written.略過數, written.失敗數, 'failure and skip retain distinct fields');
  }
});

test('unrecognized audit headers stop sending while write failures report accepted mail counts', () => {
  for (const [project, rpc, deliveryMode, headers] of [
    ['mention', 'executeMentionNotification', 'group', dashboardHeaders],
    ['dashboard', 'sendTrainingNotification', 'direct', mentionHeaders]
  ]) {
    const f = fixture(headers);
    f.trainingTabs.通知紀錄[0] = ['無法辨識的紀錄'];
    const payload = reminder('b', { deliveryMode, excludeParentalLeave: false });
    const rejected = f[project](rpc, payload);
    assert.equal(rejected.success, false);
    assert.match(rejected.message, /表頭/);
    assert.equal(f.mails.length, 0);

    f.trainingTabs.通知紀錄[0] = headers.slice();
    f.failure.logging = true;
    const accepted = f[project](rpc, payload);
    assert.equal(accepted.success, true);
    assert.equal(accepted.sentGroupsCount ?? accepted.sentCount, 1);
    assert.equal(accepted.failureCount, 0);
    assert.match(accepted.notificationLogError, /synthetic log failure/);
    assert.deepEqual(new Set(f.mails[0].to.split(',')), new Set([firstLearner, excludedLearner]));

    f.failure.logging = false;
    f[project](rpc, payload);
    const log = f.trainingTabs.通知紀錄;
    const written = Object.fromEntries(log[0].map((header, index) => [header, log.at(-1)[index]]));
    const originalCountHeader = project === 'mention' ? '收件人數' : '收件人數/組數';
    assert.equal(written[originalCountHeader], 2);
  }
});

test('dashboard mail substitutes published course titles as text only in HTML', () => {
  const f = fixture();
  const row = f.trainingTabs.課程草稿版本.find(([id, revision]) => id === 'b' && revision === 1);
  const courseTitle = '乙課 <em>進階</em>';
  row[2] = JSON.stringify({ ...JSON.parse(row[2]), title: courseTitle });
  for (const [templateType, deliveryMode] of [
    ['org_group_reminder', 'direct'], ['personalized', 'individual'], ['personalized', 'direct'],
    ['case_staff_layered_reminder', 'layered']
  ]) {
    const tpl = { subject: '{{課程名稱}}', htmlBody: '<p>{{課程名稱}}</p>{{未完成清單}}' };
    const preview = f.dashboard('previewTrainingNotification', reminder('b', {
      templateType, deliveryMode, template: tpl,
      layeredTemplates: { caseStaff: tpl, stationManager: tpl, teamLead: tpl }
    }));
    assert.equal(preview.success, true);
    assert.equal(preview.sampleSubject, courseTitle);
    assert.match(preview.sampleHtmlBody, /乙課 &lt;em&gt;進階&lt;\/em&gt;/);
  }
});

function browser(file) {
  const nodes = new Map();
  const requests = [];
  let ready;
  const node = (id) => {
    if (!nodes.has(id)) {
      const classes = new Set();
      nodes.set(id, {
        value: '', textContent: '', innerHTML: '', style: {}, checked: false, events: {},
        classList: {
          add: (item) => classes.add(item), remove: (item) => classes.delete(item),
          contains: (item) => classes.has(item), toggle: (item) => classes.has(item) ? classes.delete(item) : classes.add(item)
        },
        addEventListener(kind, listener) { this.events[kind] = listener; },
        appendChild() {}, setAttribute() {}
      });
    }
    return nodes.get(id);
  };
  const document = {
    getElementById: node, createElement: () => node(Symbol()),
    addEventListener(event, listener) { if (event === 'DOMContentLoaded') ready = listener; },
    querySelectorAll: () => []
  };
  const script = {
    get run() {
      const callbacks = {};
      const runner = new Proxy({}, {
        get(_, key) {
          if (key === 'withSuccessHandler') return (resolve) => { callbacks.resolve = resolve; return runner; };
          if (key === 'withFailureHandler') return (reject) => { callbacks.reject = reject; return runner; };
          return (payload) => { requests.push({ key, payload, ...callbacks }); };
        }
      });
      return runner;
    }
  };
  const context = vm.createContext({
    console: { error() {}, log() {}, warn() {} }, document, window: { location: {} },
    google: { script }, Swal: { fire() {}, close() {}, showLoading() {} },
    setTimeout, clearTimeout
  });
  const html = fs.readFileSync(file, 'utf8');
  const inline = Array.from(html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g), (match) => match[1]);
  vm.runInContext(inline.join('\n'), context);
  return {
    node, requests,
    start() { ready(); },
    choose(id, value) { const element = node(id); element.value = value; element.events.change({ target: element }); },
    run(expression) { return vm.runInContext(expression, context); }
  };
}

const courseOptions = [
  { courseId: legacyCourseId, title: '原有課程' },
  { courseId: 'a', title: '甲課' },
  { courseId: 'b', title: '乙課' }
];

test('mention course selection retains the latest course and uses it in notification payloads', () => {
  const page = browser('mention.html');
  const initialData = (courseId, courseTitle) => ({ success: true, courses: courseOptions, courseId, courseTitle });
  page.start();
  page.requests.shift().resolve(initialData(legacyCourseId, '原有課程'));
  page.choose('mention-course-id', 'a');
  page.choose('mention-course-id', 'b');
  const [first, second] = page.requests;
  assert.equal(first.key, 'getMentionInitialData');
  assert.equal(second.payload.courseId, 'b');
  second.resolve(initialData('b', '乙課'));
  first.resolve(initialData('a', '甲課'));
  assert.equal(page.node('header-course-title').textContent, '乙課');
  assert.equal(page.run('getFormPayload().courseId'), 'b');
});

test('dashboard course selection discards the previous course response', async () => {
  const page = browser('dashboard/dashboard.html');
  page.start();
  const bootstrap = page.requests.shift();
  bootstrap.resolve({ success: true, courses: courseOptions, courseId: legacyCourseId, courseTitle: '原有課程' });
  await new Promise(setImmediate);
  const initial = page.requests.shift();
  initial.resolve({ success: true, courseId: legacyCourseId, courseTitle: '原有課程', learners: [] });
  await new Promise(setImmediate);
  page.choose('dashboard-course-id', 'a');
  page.choose('dashboard-course-id', 'b');
  const [first, second] = page.requests;
  assert.equal(first.key, 'getTrainingDashboardData');
  assert.equal(second.payload.courseId, 'b');
  second.resolve({ success: true, courseId: 'b', courseTitle: '乙課', learners: [] });
  first.resolve({ success: true, courseId: 'a', courseTitle: '甲課', learners: [] });
  await new Promise(setImmediate);
  assert.equal(page.run('state.courseTitle'), '乙課');
  assert.equal(page.run('buildNotificationPayload().courseId'), 'b');
});
