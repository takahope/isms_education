const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const source = fs.readFileSync('code.js', 'utf8');
const frontend = fs.readFileSync('index.html', 'utf8');
const admin = 'admin@example.test';
const learner = 'learner@example.test';
const other = 'other@example.test';
const videoId = 'I7qmDmcG8oQ';
const secondVideo = 'AAAAAAAAAAA';
const headers = '題目ID 是否啟用 年度 主題 題型 題目內容 選項A 選項B 選項C 選項D 選項E 正確答案 答案說明 來源標註 備註'.split(' ');
const questions = Array.from({ length: 7 }, (_, i) => [
  '00' + (i + 1), '是', '', '主題', i === 6 ? '複選' : '單選', '第 ' + (i + 1) + ' 題',
  '甲', '乙', '丙', '', '', i === 6 ? 'A,C' : 'A', '', '', ''
]);

function fixture({ assessmentGridRows = 1000 } = {}) {
  let principal = admin;
  const sheets = new Map();
  const roster = [['信箱', '姓名', '狀態'], [learner, '甲', '在職'], [other, '乙', '在職']];
  const spreadsheet = {
    getSheetByName: (name) => sheets.get(name),
    insertSheet(name) {
      const rows = [];
      let maxRows = name === '逐課評量紀錄' ? assessmentGridRows : 10000;
      const sheet = {
        getLastRow: () => rows.length,
        getMaxRows: () => maxRows,
        insertRowsAfter: (after, count) => { maxRows += count; },
        getRange: (start, column, count, width) => {
          if (start + count - 1 > maxRows) throw new Error('超出試算表列數');
          const read = () => rows.slice(start - 1, start - 1 + count).map((row) =>
            Array.from({ length: width }, (_, index) => row[column + index - 1] ?? ''));
          return {
            getValues: read,
            getDisplayValues: () => read().map((row) => row.map(String)),
            setValues: (values) => {
              values.forEach((value, offset) => {
                rows[start + offset - 1] ??= [];
                rows[start + offset - 1].splice(column - 1, width, ...value);
              });
            }
          };
        }
      };
      sheets.set(name, sheet);
      return sheet;
    }
  };
  const context = vm.createContext({
    console: { error() {} },
    ENV: { MASTER_SHEET_ID: 'fixture' },
    Session: { getActiveUser: () => ({ getEmail: () => principal }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => admin }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      openById: () => ({ getSheetByName: (name) => ({
        getDataRange: () => ({ getDisplayValues: () => name === '人員主檔' ? roster : [['信箱']] })
      }) }),
      flush() {}
    },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { getUuid: randomUUID }
  });
  vm.runInContext(source, context);
  function call(name, payload) {
    context.payload = payload;
    return JSON.parse(vm.runInContext('JSON.stringify(' + name + '(payload))', context));
  }
  function draft(title) {
    principal = admin;
    const initial = call('saveCourseDraft', {
      title, description: '說明', videoUrl: 'https://youtu.be/' + videoId,
      watchMinutes: 0.1, questionCount: 7, passingScore: 70
    });
    return call('applyCourseQuestions', {
      courseId: initial.courseId, expectedRevision: initial.revision, rows: [headers, ...questions]
    });
  }
  function publish(saved, required = false) {
    principal = admin;
    return call('publishCourse', {
      courseId: saved.courseId, expectedRevision: saved.revision,
      mode: required ? 'selected' : 'optional', emails: [learner], confirmedEmails: required ? [learner] : []
    });
  }
  function progress(course, watchedRanges, extra = {}) {
    return call('syncLearnerCourseProgress', {
      courseId: course.courseId, revision: course.publishedRevision, videoId: course.videoId,
      watchedRanges, lastPlaybackPosition: 3, ...extra
    });
  }
  function list(course) {
    const result = call('getLearnerCourses', {});
    return [...result.available, ...result.completed].find(({ courseId }) => courseId === course.courseId);
  }
  return { context, call, progress, draft, publish, list, as: (email) => { principal = email; } };
}

test('courses use their published settings and current required lists', () => {
  const f = fixture();
  const first = f.publish(f.draft('甲課'), true);
  const draftOnly = f.draft('未發布');
  const draft = f.call('saveCourseDraft', {
    ...first, title: '草稿名稱', videoUrl: 'https://youtu.be/' + secondVideo, expectedRevision: first.revision
  });
  f.call('adjustCourseRequired', {
    courseId: first.courseId, expectedRevision: draft.revision, email: other, required: true
  });
  f.as(other);
  assert.equal(f.list(draftOnly), undefined);
  assert.equal(f.list(first)?.title, '甲課');
  assert.equal(f.list(first)?.videoId, videoId);
  assert.equal(f.list(first)?.required, true);
  f.as('unregistered@example.test');
  assert.equal(f.list(first), undefined);
});

test('progress unions ranges by account, course and source and survives switching videos', () => {
  const f = fixture();
  const first = f.publish(f.draft('甲課'));
  const second = f.publish(f.draft('乙課'));
  f.as(learner);
  const fields = { userEmail: other, watchedSecondsCount: 10000 };
  assert.equal(f.progress(first, '0-3', fields).watchedSeconds, 4);
  assert.equal(f.progress(first, '2-5', { ...fields, lastPlaybackPosition: 5 }).watchedSeconds, 6);
  assert.equal(f.progress(first, '0-3', fields).watchedSeconds, 6);
  assert.equal(f.list(second)?.watchedSeconds, 0);
  f.as(other);
  assert.equal(f.list(first)?.watchedSeconds, 0);

  f.as(admin);
  const newVideo = f.publish(f.call('saveCourseDraft', {
    ...first, watchMinutes: 0.2, videoUrl: 'https://youtu.be/' + secondVideo, expectedRevision: first.revision
  }));
  f.as(learner);
  const detail = (course) => f.call('getLearnerCourseDetail', { courseId: course.courseId });
  assert.equal(f.list(newVideo)?.status, 'watching');
  assert.deepEqual([detail(newVideo).watchedSeconds, detail(newVideo).progress], [6, null]);
  assert.equal(f.progress(first, '8-10').success, false);
  assert.equal(f.progress(newVideo, '0-4').watchedSeconds, 11);
  f.as(admin);
  const oldVideo = f.publish(f.call('saveCourseDraft', {
    ...newVideo, videoUrl: 'https://youtu.be/' + videoId, expectedRevision: newVideo.revision
  }));
  f.as(learner);
  assert.equal(detail(oldVideo).progress.watchedRanges, '0-5');
  assert.equal(detail(oldVideo).watchedSeconds, 11);
});

test('imported progress totals survive synchronization when older ranges have gaps', () => {
  const f = fixture();
  const course = f.publish(f.draft('舊課'));
  f.context.imported = { courseId: course.courseId, email: learner, videoId };
  vm.runInContext(`
    writeCourseLearningRows_(
      SpreadsheetApp.getActiveSpreadsheet(), COURSE_PROGRESS_SHEET, COURSE_PROGRESS_HEADERS,
      [encodeCourseProgressRow_(imported.courseId, imported.email, imported.videoId, {
        watchedRanges: '0-1', watchedSecondsCount: 4, lastPlaybackPosition: 1,
        updatedAt: '2026-01-01T00:00:00.000Z'
      })]
    )
  `, f.context);
  f.as(learner);
  assert.equal(f.progress(course, '2-2').watchedSeconds, 4);
  assert.equal(f.progress(course, '3-4').watchedSeconds, 5);
});

test('eligible learner can retry and a passing attempt is graded once using its server snapshot', () => {
  const f = fixture();
  const course = f.publish(f.draft('評量課程'));
  f.as(learner);
  const key = { courseId: course.courseId };
  const begin = () => f.call('startLearnerCourseAssessment', key);
  const send = (attempt, count) => f.call('submitLearnerCourseAssessment', {
    ...key, userEmail: other, score: 100, isPassed: true, attemptId: attempt.attemptId,
    answers: attempt.questions.map(({ questionId }) => ({
      questionId, selectedAnswers: questionId < '00' + (count + 1) ? ['A'] : ['B']
    }))
  });
  assert.equal(begin().success, false);
  assert.equal(f.progress(course, '0-5').success, true);
  const failed = begin();
  assert.equal(failed.questions.length, 7);
  assert.equal(failed.questions[0].answerCodes, undefined);
  f.as(other);
  assert.equal(send(failed, 5).success, false);
  f.as(learner);
  assert.equal(send(failed, 4).isPassed, false);
  assert.equal(f.list(course).status, 'assessment_pending');

  const passed = begin();
  const duplicateTab = begin();
  const result = send(passed, 5);
  assert.deepEqual([result.score, result.isPassed], [71, true]);
  assert.deepEqual(send(passed, 0), result);
  assert.equal(send(duplicateTab, 5).success, false);
  assert.equal(begin().success, false);
  const beforeReplay = f.list(course);
  assert.deepEqual(beforeReplay.attempts.map((a) => a.score), [57, 71]);
  assert.equal(f.progress(course, '6-10').success, true);
  assert.deepEqual(f.list(course), beforeReplay);

  f.as(admin);
  const newRevision = f.publish(f.call('saveCourseDraft', {
    ...course, watchMinutes: 0.5, videoUrl: 'https://youtu.be/' + secondVideo, expectedRevision: course.revision
  }));
  f.as(learner);
  assert.equal(f.list(newRevision).status, 'completed');
  assert.equal(f.list(newRevision).completedAt, beforeReplay.completedAt);
  assert.deepEqual(send(passed, 0), result);
});

test('republished course rejects a pending old assessment and unauthorized progress', () => {
  const f = fixture();
  const course = f.publish(f.draft('改版課程'));
  f.as(learner);
  assert.equal(f.progress(course, '0-5', { authContext: { isShadowAuth: true } }).success, false);
  assert.equal(f.progress(course, '0-5').success, true);
  const attempt = f.call('startLearnerCourseAssessment', { courseId: course.courseId });
  f.as(admin);
  const changed = f.publish(f.call('saveCourseDraft', {
    ...course, watchMinutes: 2, expectedRevision: course.revision
  }));
  f.as(learner);
  assert.match(f.call('submitLearnerCourseAssessment', {
    courseId: course.courseId, attemptId: attempt.attemptId, answers: []
  }).message, /版本/);
  assert.equal(f.list(changed).status, 'watching');
});

test('eligible assessments continue when their journal reaches the existing sheet limit', () => {
  const f = fixture({ assessmentGridRows: 8 });
  const course = f.publish(f.draft('大量紀錄'));
  f.as(learner);
  f.progress(course, '0-5');
  const first = f.call('startLearnerCourseAssessment', { courseId: course.courseId });
  assert.equal(first.success, true);
  const second = f.call('startLearnerCourseAssessment', { courseId: course.courseId });
  assert.equal(second.success, true);
  assert.notEqual(second.attemptId, first.attemptId);
});

test('learner page routes a course and revision through progress and waits before starting assessment', () => {
  assert.match(frontend, /callServer\('getLearnerCourseDetail'/);
  assert.match(frontend, /syncLearnerCourseProgress/);
  assert.match(frontend, /await scheduleProgressSync\('proceed_to_quiz'/);
  assert.match(frontend, /startLearnerCourseAssessment/);
  assert.match(frontend, /submitLearnerCourseAssessment/);
});

test('quiz answers preserve imported question IDs containing line breaks', () => {
  const importedId = '第 01 題\n補充';
  const quiz = {
    innerHTML: '',
    querySelectorAll(selector) {
      assert.doesNotMatch(selector, /\n/);
      const name = selector.match(/^input\[name="([a-z_0-9]+)"\]:checked$/)?.[1];
      assert.ok(name);
      assert.ok(this.innerHTML.includes('name="' + name + '"'));
      return [{ value: name.endsWith('0') ? 'A' : 'B' }];
    }
  };
  const context = vm.createContext({
    document: { getElementById: () => quiz },
    currentQuizQuestions: [importedId, '002'].map((questionId) => ({
      questionId, type: '單選', prompt: '合成題目', options: [
        { code: 'A', text: '甲' }, { code: 'B', text: '乙' }
      ]
    })),
    escapeHtml: String
  });
  const functions = frontend.slice(frontend.indexOf('    function renderQuizQuestions('),
    frontend.indexOf('    function submitQuiz('));
  const answers = vm.runInContext(functions +
    '\nrenderQuizQuestions(currentQuizQuestions); JSON.stringify(collectQuizAnswers());', context);
  assert.deepEqual(JSON.parse(answers), [
    { questionId: importedId, selectedAnswers: ['A'] },
    { questionId: '002', selectedAnswers: ['B'] }
  ]);
});
