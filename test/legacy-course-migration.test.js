const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync('code.js', 'utf8');
const courseId = 'legacy-isms-training';
const title = '臺灣人體生物資料庫資訊安全暨個人資料保護政策規範與案例分享';
const alias = '已核對的舊課程名稱';
const videoId = 'I7qmDmcG8oQ';
const admin = 'admin@example.test';
const notifier = 'notifier@example.test';
const completer = 'completed@example.test';
const qualified = 'qualified@example.test';
const partial = 'partial@example.test';
const questionHeaders = '題目ID 是否啟用 年度 主題 題型 題目內容 選項A 選項B 選項C 選項D 選項E 正確答案 答案說明 來源標註 備註'.split(' ');
const trainingHeaders = '時間戳記 姓名 使用者信箱 課程名稱 測驗分數 測驗結果 測驗批次ID 題目數 及格門檻'.split(' ');
const answerHeaders = '時間戳記 測驗批次ID 姓名 使用者信箱 課程名稱 題目序號 題目ID 主題 題型 題目內容 選項快照 正確答案 作答答案 是否答對 本題得分 來源標註'.split(' ');
const progressHeaders = '使用者信箱 課程名稱 影片ID 已觀看區間 已觀看秒數 最後播放位置 最後更新時間 最後同步來源版本'.split(' ');

function fixture() {
  let principal = admin;
  let writeFailureSheet = '';
  let nextUuid = '';
  const properties = { COURSE_ADMIN_EMAILS: admin, DASHBOARD_ALLOWED_EMAILS: notifier };
  const sourceRows = {
    題庫: [questionHeaders, ...Array.from({ length: 10 }, (_, index) => [
      String(index + 1).padStart(3, '0'), '是', '115', '安全', '單選', '第 ' + (index + 1) + ' 題',
      '甲', '乙', '', '', '', 'A', '', '', ''
    ])],
    訓練紀錄: [
      trainingHeaders,
      ['2026/09/01 15:30:00', '甲', completer, title, 50, '未通過', 'attempt-1', 10, 70],
      [new Date('2026-09-03T01:00:00Z'), '甲', completer, alias, 70, '通過', '0002', 10, 70],
      ['2026/09/02 上午 8:00:00', '甲', completer, title, 90, '通過', 'attempt-3', 10, 70],
      ['2026/09/01 15:30:00', '乙', qualified, title, 20, '未通過', 'duplicate', 10, 70],
      ['2026/09/01 15:30:00', '丙', partial, '未確認的課名', 100, '通過', 'duplicate', 10, 70]
    ],
    答題紀錄: [
      answerHeaders,
      ['2026/09/03 09:00:00', '0002', '甲', completer, alias, 1, '001', '安全', '單選',
        '第 1 題', 'A:甲 | B:乙', 'A', 'A', '是', 10, '範例'],
      ['2026/09/01 15:30:00', 'orphan-batch', '乙', qualified, title, 1, '001'],
      ['2026/09/03 09:00:00', '0002', '乙', qualified, alias, 2, '002']
    ],
    觀看進度: [
      progressHeaders,
      [qualified, alias, videoId, '0-3599', 3600, 3599, '2026-09-01T14:00:00Z', '2'],
      [partial, title, videoId, '0-599|590-1199', 1200, 1199, '2026-09-01T14:00:00Z', '2'],
      [completer, title, 'AAAAAAAAAAA', '0-599', 600, 599, '2026-09-01T14:00:00Z', '2']
    ]
  };
  const sheets = new Map();
  const writeCounts = new Map();
  const workbook = {
    getSheetByName: (name) => sheets.get(name),
    insertSheet(name, rows = []) {
      assert(!sheets.has(name));
      let capacity = 12;
      const sheet = {
        getLastRow: () => rows.length,
        getMaxRows: () => capacity,
        insertRowsAfter(position, count) {
          assert.equal(position, capacity);
          capacity += count;
        },
        getLastColumn: () => Math.max(0, ...rows.map((row) => row.length)),
        getDataRange: () => sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()),
        getRange(start, column, height, width) {
          assert(start + height - 1 <= capacity);
          const read = () => rows.slice(start - 1, start - 1 + height).map((row) =>
            Array.from({ length: width }, (_, index) => row[column + index - 1] ?? ''));
          return {
            getValues: read,
            getDisplayValues: () => read().map((row) => row.map((value) =>
              value instanceof Date ? value.toISOString() : String(value))),
            setNumberFormat() {},
            setValues(values) {
              assert.equal(values.length, height);
              assert(values.every((row) => row.length === width));
              if (name === writeFailureSheet) {
                writeFailureSheet = '';
                throw new Error('模擬寫入中斷');
              }
              writeCounts.set(name, (writeCounts.get(name) || 0) + 1);
              values.forEach((value, index) => {
                rows[start + index - 1] ??= [];
                rows[start + index - 1].splice(column - 1, width, ...value);
              });
            }
          };
        }
      };
      sheets.set(name, sheet);
      return sheet;
    }
  };
  Object.entries(sourceRows).forEach(([name, rows]) => workbook.insertSheet(name, rows));
  const people = [
    ['信箱', '姓名', '狀態'],
    [completer, '甲', '在勤'],
    [qualified, '乙', '在勤'],
    [partial, '丙', '在勤']
  ];
  const context = vm.createContext({
    console: { error() {} },
    ENV: { MASTER_SHEET_ID: 'fixture' },
    Session: { getActiveUser: () => ({ getEmail: () => principal }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => properties[key] || null }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => workbook, flush() {}, openById: () => ({
      getSheetByName: (name) => ({
        getDataRange: () => ({ getDisplayValues: () => name === '人員主檔' ? people : [['信箱']] })
      })
    }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    CacheService: { getScriptCache: () => ({ put() {} }) },
    Utilities: { getUuid: () => {
      const uuid = nextUuid || randomUUID();
      nextUuid = '';
      return uuid;
    }, DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (algorithm, value) => Array.from(createHash(algorithm).update(value).digest()) }
  });
  vm.runInContext(source, context);
  return {
    sourceRows,
    writeCounts,
    properties,
    workbook,
    as: (email) => { principal = email; },
    failNextWrite: (name) => { writeFailureSheet = name; },
    useUuid: (id) => { nextUuid = id; },
    call(name, payload) {
      context.payload = payload;
      return JSON.parse(vm.runInContext('JSON.stringify(' + name + '(payload))', context));
    }
  };
}

const selection = { titleAliases: [alias], requiredEmails: [qualified, completer] };

test('migration previews legacy row links and confirmed roster without writing', () => {
  const f = fixture();
  f.as(notifier);
  assert.throws(() => f.call('previewLegacyCourseMigration', selection), /權限/);
  f.as(admin);
  const result = f.call('previewLegacyCourseMigration', selection);
  assert.equal(result.courseId, courseId);
  assert.deepEqual(result.roster.map((person) => person.email).sort(), [completer, qualified]);
  assert.deepEqual(result.cohorts, { completed: 1, assessmentPending: 1, watching: 1 });
  assert.deepEqual(result.mapped, { 題庫: 10, 訓練紀錄: 3, 答題紀錄: 1, 觀看進度: 2 });
  assert.deepEqual(result.issues.map(({ sheet, row }) => [sheet, row]), [
    ['訓練紀錄', 5], ['訓練紀錄', 6], ['答題紀錄', 3], ['答題紀錄', 4], ['觀看進度', 4]
  ]);
  assert.equal(f.writeCounts.size, 0);
});

test('migration preserves original rows and exposes historic results and eligibility after one publication', () => {
  const f = fixture();
  const original = structuredClone(f.sourceRows);
  const preview = f.call('previewLegacyCourseMigration', selection);
  const request = { ...selection, previewHash: preview.previewHash, confirmedRoster: true, acknowledgedIssues: true };
  f.as(notifier);
  assert.throws(() => f.call('applyLegacyCourseMigration', request), /權限/);
  f.as(admin);
  assert.throws(() => f.call('applyLegacyCourseMigration', { ...request, confirmedRoster: false }), /必修/);
  assert.throws(() => f.call('applyLegacyCourseMigration', { ...request, acknowledgedIssues: false }), /待確認/);
  assert.equal(f.writeCounts.size, 0);
  f.properties.COURSE_LEARNING_WRITES_PAUSED = 'true';
  const applied = f.call('applyLegacyCourseMigration', request);
  f.properties.COURSE_LEARNING_WRITES_PAUSED = '';
  assert.equal(applied.alreadyApplied, false);
  assert.deepEqual(f.sourceRows, original);
  assert.equal(f.workbook.getSheetByName('舊課遷移對帳').getLastRow(), 23);
  const writes = [...f.writeCounts];
  assert.equal(f.call('applyLegacyCourseMigration', request).alreadyApplied, true);
  assert.deepEqual([...f.writeCounts], writes);

  f.as(completer);
  const completed = f.call('getLearnerCourseDetail', { courseId });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.required, true);
  assert.equal(completed.completedAt, '2026-09-03T01:00:00.000Z');
  assert.deepEqual(completed.attempts.map(({ attemptId, score }) => [attemptId, score]), [
    ['attempt-1', 50], ['0002', 70], ['attempt-3', 90]
  ]);
  assert.equal(f.call('startLearnerCourseAssessment', { courseId }).success, false);
  f.as(qualified);
  const eligible = f.call('getLearnerCourseDetail', { courseId });
  assert.equal(eligible.status, 'assessment_pending');
  assert.equal(eligible.watchedSeconds, 3600);
  assert.equal(eligible.progress.lastPlaybackPosition, 3599);
  const assessment = f.call('startLearnerCourseAssessment', { courseId });
  assert.deepEqual([assessment.success, assessment.questionCount, assessment.passingScore], [true, 10, 70]);
  assert(assessment.questions.some(({ questionId }) => questionId === '001'));
  f.as(partial);
  const watching = f.call('getLearnerCourseDetail', { courseId });
  assert.equal(watching.required, false);
  assert.equal(watching.status, 'watching');
  assert.equal(watching.watchedSeconds, 1200);
  assert.equal(watching.progress.watchedRanges, '0-1199');
});

test('source drift rejects stale confirmation and a staged migration can resume after an interrupted write', () => {
  const f = fixture();
  const preview = () => f.call('previewLegacyCourseMigration', selection);
  const apply = (result) => f.call('applyLegacyCourseMigration', { ...selection, previewHash: result.previewHash,
    confirmedRoster: true, acknowledgedIssues: true });
  const stale = preview();
  f.sourceRows.訓練紀錄[1][4] = 60;
  assert.throws(() => apply(stale), /重新預覽/);
  assert.equal(f.writeCounts.size, 0);

  const current = preview();
  f.properties.COURSE_LEARNING_WRITES_PAUSED = 'true';
  f.failNextWrite('逐課評量紀錄');
  assert.throws(() => apply(current), /模擬寫入中斷/);
  assert.equal(preview().migrationStatus, 'staged');
  f.as(completer);
  assert.equal(f.call('getLearnerCourseDetail', { courseId }).success, false);
  assert.match(f.call('getQuizQuestions').message, /暫停/);
  f.as(admin);
  assert.equal(apply(current).alreadyApplied, false);
  assert.equal(f.writeCounts.get('舊課遷移對帳'), 1);
  assert.equal(f.writeCounts.get('逐課觀看進度'), 1);
  assert.equal(f.writeCounts.get('逐課評量紀錄'), 1);
  assert.equal(f.writeCounts.get('課程草稿版本'), 1);
  assert.equal(preview().migrationStatus, 'published');
});

test('freeze keeps public reads available and rejects both learning write paths', () => {
  const f = fixture();
  f.properties.COURSE_LEARNING_WRITES_PAUSED = 'true';
  f.as(qualified);
  const oldQuiz = f.call('getQuizQuestions');
  assert.equal(oldQuiz.success, false);
  assert.match(oldQuiz.message, /暫停/);
  assert.equal(f.writeCounts.size, 0);

  f.as(admin);
  const preview = f.call('previewLegacyCourseMigration', selection);
  f.properties.COURSE_LEARNING_WRITES_PAUSED = 'true';
  f.call('applyLegacyCourseMigration', { ...selection, previewHash: preview.previewHash,
    confirmedRoster: true, acknowledgedIssues: true });
  f.as(qualified);
  assert.equal(f.call('getLearnerCourseDetail', { courseId }).status, 'assessment_pending');
  assert.match(f.call('startLearnerCourseAssessment', { courseId }).message, /暫停/);
  f.properties.COURSE_LEARNING_WRITES_PAUSED = '';
  assert.match(f.call('getQuizQuestions').message, /重新載入/);
  assert.equal(f.call('startLearnerCourseAssessment', { courseId }).success, true);
});

test('legacy batch IDs cannot replay a different course assessment with the same ID', () => {
  const f = fixture();
  const draft = f.call('saveCourseDraft', {
    title: '新課', videoUrl: 'https://youtu.be/' + videoId, watchMinutes: 0.1, questionCount: 1, passingScore: 70
  });
  const withQuestions = f.call('applyCourseQuestions', {
    courseId: draft.courseId, expectedRevision: draft.revision, rows: f.sourceRows.題庫
  });
  const published = f.call('publishCourse', {
    courseId: draft.courseId, expectedRevision: withQuestions.revision, mode: 'optional', confirmedEmails: []
  });
  const otherCourse = { courseId: published.courseId };
  f.as(completer);
  assert.equal(f.call('syncLearnerCourseProgress', { ...otherCourse, revision: published.publishedRevision, videoId,
    watchedRanges: '0-5', lastPlaybackPosition: 5 }).success, true);
  f.useUuid('0002');
  const attempt = f.call('startLearnerCourseAssessment', otherCourse);
  assert.equal(attempt.attemptId, '0002');

  f.as(admin);
  const preview = f.call('previewLegacyCourseMigration', selection);
  f.properties.COURSE_LEARNING_WRITES_PAUSED = 'true';
  f.call('applyLegacyCourseMigration', { ...selection, previewHash: preview.previewHash,
    confirmedRoster: true, acknowledgedIssues: true });
  f.properties.COURSE_LEARNING_WRITES_PAUSED = '';
  f.as(completer);
  const outcome = f.call('submitLearnerCourseAssessment', { ...otherCourse, attemptId: attempt.attemptId,
    answers: attempt.questions.map(({ questionId }) => ({ questionId, selectedAnswers: ['B'] })) });
  assert.deepEqual([outcome.score, outcome.isPassed], [0, false]);
  const old = f.call('getLearnerCourseDetail', { courseId });
  assert.equal(old.attempts.find(({ attemptId }) => attemptId === '0002').score, 70);
});

test('existing simple statistics read migrated legacy attempts and later legacy assessments without scores', () => {
  const f = fixture();
  const preview = f.call('previewLegacyCourseMigration', selection);
  f.properties.COURSE_LEARNING_WRITES_PAUSED = 'true';
  f.call('applyLegacyCourseMigration', { ...selection, previewHash: preview.previewHash,
    confirmedRoster: true, acknowledgedIssues: true });
  f.properties.COURSE_LEARNING_WRITES_PAUSED = '';
  f.as(qualified);
  const before = f.call('getSimpleTrainingStats');
  assert.equal(before.summary.totalEligible, 3);
  assert.equal(before.summary.passedCount, 1);
  assert.equal(before.learners.find(({ email }) => email === qualified).trainingStatus, 'unattempted');
  const test = f.call('startLearnerCourseAssessment', { courseId });
  const result = f.call('submitLearnerCourseAssessment', { courseId, attemptId: test.attemptId,
    answers: test.questions.map(({ questionId }) => ({ questionId, selectedAnswers: ['A'] })) });
  assert.equal(result.isPassed, true);
  const after = f.call('getSimpleTrainingStats');
  assert.equal(after.summary.passedCount, 2);
  assert.equal(f.call('getCurrentUserProfile', { videoTitle: title }).trainingStatus.state, 'passed');
  assert.equal(after.learners.find(({ email }) => email === qualified).trainingStatus, 'passed');
  assert(after.learners.every((row) => Object.keys(row).every((key) => !/score/i.test(key))));
});

test('legacy migration will not start while learning writes are enabled', () => {
  const f = fixture();
  const preview = f.call('previewLegacyCourseMigration', selection);
  assert.throws(() => f.call('applyLegacyCourseMigration', { ...selection, previewHash: preview.previewHash,
    confirmedRoster: true, acknowledgedIssues: true }), /暫停/);
  assert.equal(f.writeCounts.size, 0);
});

test('ambiguous interval-less credit is preserved and flagged for reconciliation', () => {
  const f = fixture();
  f.sourceRows.觀看進度[2][3] = '';
  const preview = f.call('previewLegacyCourseMigration', selection);
  assert(preview.issues.some(({ sheet, row, reason }) => sheet === '觀看進度' && row === 3 && /區間/.test(reason)));
  assert.equal(preview.mapped.觀看進度, 2);
  f.properties.COURSE_LEARNING_WRITES_PAUSED = 'true';
  f.call('applyLegacyCourseMigration', { ...selection, previewHash: preview.previewHash,
    confirmedRoster: true, acknowledgedIssues: true });
  f.as(partial);
  const course = f.call('getLearnerCourseDetail', { courseId });
  assert.equal(course.watchedSeconds, 1200);
  assert.equal(course.progress.watchedRanges, '');
});
