const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const source = fs.readFileSync('code.js', 'utf8');
const headers = '題目ID 是否啟用 年度 主題 題型 題目內容 選項A 選項B 選項C 選項D 選項E 正確答案 答案說明 來源標註 備註'.split(' ');
const question = (id, prompt, enabled = '是') =>
  [id, enabled, '', '', '單選', prompt, '是', '否', '', '', '', 'A', '', '', ''];

function fixture() {
  let principal = 'admin@example.test';
  const sheets = new Map();
  const context = vm.createContext({
    Session: { getActiveUser: () => ({ getEmail: () => principal }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: () => 'admin@example.test, partner@example.test'
    }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({
      getSheetByName: (name) => sheets.get(name),
      insertSheet: (name) => {
        const rows = [];
        const sheet = {
          getLastRow: () => rows.length,
          getRange: (start, column, count) => ({
            getValues: () => rows.slice(start - 1, start - 1 + count),
            setValues: (values) => rows.splice(start - 1, values.length, ...values)
          })
        };
        sheets.set(name, sheet);
        return sheet;
      }
    }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { getUuid: randomUUID, parseCsv: (value) => value.split('\n').map((line) => line.split(',')) }
  });
  vm.runInContext(source, context);
  return {
    as: (email) => { principal = email; },
    call: (name, payload) => {
      context.payload = payload;
      return JSON.parse(vm.runInContext('JSON.stringify(' + name + '(payload))', context));
    }
  };
}

const draft = {
  title: '課程一', description: '說明', videoUrl: 'https://youtu.be/I7qmDmcG8oQ',
  watchMinutes: 20, questionCount: 2, passingScore: 70
};

test('course administrators share drafts and stale editors cannot overwrite', () => {
  const f = fixture();
  f.as('not-admin@example.test');
  assert.throws(() => f.call('saveCourseDraft', draft), /權限/);
  f.as('admin@example.test');
  const saved = f.call('saveCourseDraft', draft);
  f.as('partner@example.test');
  const changed = f.call('saveCourseDraft', { ...saved, title: '修改', expectedRevision: saved.revision });
  assert.equal(changed.title, '修改');
  assert.equal(changed.updatedBy, 'partner@example.test');
  assert.throws(() => f.call('saveCourseDraft', { ...saved, expectedRevision: saved.revision }), /版本/);
  assert.equal(f.call('listCourseDrafts')[0].title, '修改');
});

test('both formats preview the same merge and invalid rows leave the draft intact', () => {
  const f = fixture();
  const saved = f.call('saveCourseDraft', draft);
  const input = { courseId: saved.courseId, expectedRevision: saved.revision };
  const rows = [headers, question('001', '甲'), question('002', '乙')];
  const csv = '\ufeff' + rows.map((row) => row.join(',')).join('\n');
  assert.deepEqual(f.call('previewCourseQuestions', { ...input, csv }),
    f.call('previewCourseQuestions', { ...input, rows }));
  const applied = f.call('applyCourseQuestions', { ...input, rows });
  const updatedInput = { ...input, expectedRevision: applied.revision };
  const preview = f.call('previewCourseQuestions', { ...updatedInput, rows: [headers, question('001', '新甲', '否')] });
  assert.deepEqual([preview.updated, preview.retained, preview.enabled, preview.missing], [1, 1, 1, 1]);
  const errors = f.call('previewCourseQuestions', { ...updatedInput, rows: [headers, question('001', '新甲'), question('001', '重複')] });
  assert.equal(errors.errors[0].row, 3);
  assert.throws(() => f.call('applyCourseQuestions', { ...updatedInput, rows: [headers, question('', '空白')] }), /題庫/);
  assert.equal(f.call('listCourseDrafts')[0].revision, applied.revision);
});
