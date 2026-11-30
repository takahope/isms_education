const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync('code.js', 'utf8');
const title = '臺灣人體生物資料庫資訊安全暨個人資料保護政策規範與案例分享';
const learner = 'learner@example.test';

function loadCourses(progress, records, email = learner) {
  const tables = {
    觀看進度: [['header'], [learner, title, 'I7qmDmcG8oQ', '', String(progress)]],
    訓練紀錄: [['header'], ...records]
  };
  const spreadsheet = {
    getSheetByName(name) {
      const rows = tables[name];
      if (!rows) return null;
      return { getLastRow: () => rows.length, getRange: (start, column, count) => ({
        getDisplayValues: () => rows.slice(start - 1, start - 1 + count)
      }) };
    }
  };
  const context = vm.createContext({
    Session: { getActiveUser: () => ({ getEmail: () => email }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => spreadsheet },
    payload: { userEmail: 'other@example.test', videoTitle: '其他課程' }
  });
  vm.runInContext(source, context);
  return JSON.parse(vm.runInContext('JSON.stringify(getLearnerCourses(payload))', context));
}

test('legacy course list distinguishes partial watching and assessment eligibility', () => {
  const partial = loadCourses(1200, []);
  const eligible = loadCourses(3600, [['2026/11/01', '', learner, title, '60', '未通過']]);
  assert.equal(partial.available[0].watchedSeconds, 1200);
  assert.equal(partial.available[0].status, 'watching');
  assert.equal(eligible.available[0].status, 'assessment_pending');
  assert.equal(partial.available[0].courseId, eligible.available[0].courseId);
});

test('existing passes stay complete and only the signed-in learner sees their results', () => {
  const result = loadCourses(0, [
    ['2026/11/01', '', learner, title, '60', '未通過'],
    ['2026/11/02', '', learner, title, '80', '通過'],
    ['2026/11/03', '', 'other@example.test', title, '100', '通過'],
    ['2026/11/04', '', learner, '其他課程', '100', '通過']
  ]);
  assert.equal(result.available.length, 0);
  assert.equal(result.completed[0].completedAt, '2026/11/02');
  assert.deepEqual(result.completed[0].attempts.map((a) => a.score), [60, 80]);
  assert.equal(loadCourses(3600, [], '').success, false);
});
