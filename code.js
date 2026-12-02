/**
 * ==========================================
 * 後端邏輯：Google Apps Script (Code.gs)
 * ==========================================
 */

const QUIZ_CONFIG = {
  questionSheetName: '題庫',
  trainingRecordSheetName: '訓練紀錄',
  answerRecordSheetName: '答題紀錄',
  progressSheetName: '觀看進度',
  questionCount: 10,
  passingScore: 70,
  pointsPerQuestion: 10,
  cacheSeconds: 6 * 60 * 60
};

const LEGACY_LEARNER_COURSE = Object.freeze({
  courseId: 'legacy-isms-training',
  title: '臺灣人體生物資料庫資訊安全暨個人資料保護政策規範與案例分享',
  videoId: 'I7qmDmcG8oQ',
  requiredWatchSeconds: 3600
});

function getLearnerCourses(payload) {
  return runLearnerCourseRequest_(() => {
    const identity = resolveLearnerCourseIdentity_(payload);
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const courses = readPublishedCourses_(spreadsheet);
    const available = [];
    const completed = [];
    const add = (entry) => (entry.status === 'completed' ? completed : available).push(entry);
    const legacyId = LEGACY_LEARNER_COURSE.courseId;

    if (!courses.has(legacyId)) add(readLegacyLearnerCourse_(spreadsheet, identity.email));
    const visibleCourses = identity.isShadowAuth
      ? [courses.get(legacyId)].filter(Boolean)
      : courses.size && isActiveCourseLearner_(identity.email) ? [...courses.values()] : [];
    if (visibleCourses.length) {
      const data = readCourseLearningData_(spreadsheet, { email: identity.email });
      visibleCourses.forEach((course) => {
        const state = readCourseLearningStates_(spreadsheet, course, data).get(identity.email);
        add(describeLearnerCourse_(course, identity.email, state));
      });
    }
    return { success: true, available, completed };
  });
}

function readLegacyLearnerCourse_(spreadsheet, email) {
  const course = LEGACY_LEARNER_COURSE;
  const progress = findProgressRow_(spreadsheet.getSheetByName(QUIZ_CONFIG.progressSheetName),
    email, course.videoId);
  const attempts = readCourseAttemptRows_(spreadsheet, email, course.title).map((row) => ({
    date: String(row[0] || '').trim(),
    score: row[4] === '' ? null : Number(row[4]),
    passed: String(row[5] || '').trim() === '通過'
  }));
  return { ...course, legacy: true,
    ...describeCourseLearningState_(course.requiredWatchSeconds,
      Math.max(0, Number(progress && progress.watchedSecondsCount) || 0), attempts) };
}

const STATION_EDITOR_CONFIG = {
  personnelSheetName: '人員主檔',
  orgSheetName: '組織架構樹',
  assignmentSheetName: '人員職務配置',
  stationCodePrefix: 'GRP-CO-'
};

const SHEET_HEADERS = {
  題庫: ['題目ID', '是否啟用', '年度', '主題', '題型', '題目內容', '選項A', '選項B', '選項C', '選項D', '選項E', '正確答案', '答案說明', '來源標註', '備註'],
  訓練紀錄: ['時間戳記', '姓名', '使用者信箱', '課程名稱', '測驗分數', '測驗結果', '測驗批次ID', '題目數', '及格門檻'],
  答題紀錄: ['時間戳記', '測驗批次ID', '姓名', '使用者信箱', '課程名稱', '題目序號', '題目ID', '主題', '題型', '題目內容', '選項快照', '正確答案', '作答答案', '是否答對', '本題得分', '來源標註'],
  觀看進度: ['使用者信箱', '課程名稱', '影片ID', '已觀看區間', '已觀看秒數', '最後播放位置', '最後更新時間', '最後同步來源版本']
};

// 1. 發佈為 Web App 時的進入點 (支援 ?page=stats 簡易統計頁面, ?page=mention 通知頁面, ?page=course-admin 課程管理頁面, ?op=...&auth=... 免登入專屬連結)
function doGet(e) {
  const page = e && e.parameter && e.parameter.page ? String(e.parameter.page).trim().toLowerCase() : '';
  if (page === 'course-admin') {
    try {
      requireCourseAdmin_();
    } catch (_) {
      return HtmlService.createHtmlOutput('您沒有課程管理權限。').setTitle('課程管理');
    }
    return HtmlService.createTemplateFromFile('course-admin')
      .evaluate()
      .setTitle('課程管理')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }

  if (page === 'mention') {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      return HtmlService.createHtmlOutput(buildMentionAccessDeniedHtml_(viewerEmail))
        .setTitle('權限不足 - 通知台')
        .addMetaTag('viewport', 'width=device-width, initial-scale=1')
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
    }

    const template = HtmlService.createTemplateFromFile('mention');
    template.webAppUrl = resolveBaseCourseUrl_('');
    return template.evaluate()
      .setTitle('資安教育訓練未完成通知台')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  if (page === 'stats') {
    return HtmlService.createTemplateFromFile('stats')
      .evaluate()
      .setTitle('即時課程統計儀表板')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  const op = e && e.parameter && e.parameter.op ? String(e.parameter.op).trim() : '';
  const auth = e && e.parameter && e.parameter.auth ? String(e.parameter.auth).trim() : '';
  let authContext = { isShadowAuth: false };

  if (op && auth) {
    try {
      const courseTitle = (typeof MENTION_CONFIG !== 'undefined' && MENTION_CONFIG.defaultCourseTitle) || '115年度資訊安全暨個人資料保護教育訓練';
      const res = validateLearnerCapabilityAccess_(courseTitle, op, auth);
      authContext = {
        isShadowAuth: true,
        op,
        auth,
        effectiveEmail: res.effectiveEmail,
        learnerName: res.name
      };
    } catch (err) {
      return HtmlService.createHtmlOutput(
        '<div style="padding: 24px; font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif; max-width: 500px; margin: 50px auto; border: 1px solid #fed7d7; border-radius: 12px; background: #fff5f5; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">' +
        '<h2 style="color: #c53030; margin-top: 0; font-size: 20px;">🚫 認證連結無效或已過期</h2>' +
        '<p style="color: #4a5568; font-size: 14px; line-height: 1.6;">' + escapeHtml_(err.message || '無法通過身分校驗') + '</p>' +
        '<p style="color: #718096; font-size: 12px; margin-bottom: 0;">若有疑問，請洽詢資安承辦人員。</p>' +
        '</div>'
      ).setTitle('身分驗證失敗 - 資安教育訓練')
       .addMetaTag('viewport', 'width=device-width, initial-scale=1');
    }
  }

  const template = HtmlService.createTemplateFromFile('index');
  template.authContext = JSON.stringify(authContext);
  const isUrlBypass = Boolean(e && e.parameter && (String(e.parameter.bg).trim() === '1' || String(e.parameter.bg_play).trim() === '1'));
  const allowBg = isBackgroundPlayAllowed_();
  template.allowBackgroundPlay = (allowBg || isUrlBypass) ? 'true' : 'false';
  return template.evaluate()
      .setTitle('臺灣人體生物資料庫資安暨個資教育訓練')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

// 2. 獲取當前登入使用者的 Email (供前端顯示)
function getCurrentUserEmail() {
  try {
    return Session.getActiveUser().getEmail() || '';
  } catch (e) {
    return '';
  }
}

function getCurrentUserProfile(payload) {
  const normalizedPayload = normalizeCurrentUserProfilePayload_(payload);
  let effectiveEmail = getCurrentUserEmail();

  if (payload && payload.authContext && payload.authContext.isShadowAuth) {
    try {
      const authUser = resolveAuthenticatedUser_(payload, normalizedPayload.videoTitle);
      if (authUser && authUser.email) {
        effectiveEmail = authUser.email;
      }
    } catch (e) {
      console.warn('解析 authContext 失敗:', e);
    }
  }

  try {
    const context = buildHomeProfileContext_(effectiveEmail);
    const trainingStatus = getCourseCompletionStatus_(
      context.viewer.email,
      normalizedPayload.videoTitle
    );

    return {
      success: true,
      email: context.viewer.email,
      name: context.viewer.name,
      assignments: context.assignments,
      managedStations: context.managedStations,
      isStationManager: context.viewer.isStationManager,
      isStationStaff: context.viewer.isStationStaff,
      canEditStationAssignments: context.viewer.canEditStationAssignments,
      canSeeEasterEgg: context.viewer.canSeeEasterEgg,
      trainingStatus
    };
  } catch (error) {
    console.error('讀取首頁人員資料失敗:', error);
    return {
      success: false,
      email: effectiveEmail || '',
      name: '',
      assignments: [],
      managedStations: [],
      isStationManager: false,
      isStationStaff: false,
      canEditStationAssignments: false,
      canSeeEasterEgg: false,
      trainingStatus: buildTrainingStatusSummary_('not_attempted'),
      message: error && error.message ? error.message : '無法讀取人員資料'
    };
  }
}

function getStationAssignmentEditorData() {
  const viewerEmail = normalizeEmail_(getCurrentUserEmail());

  try {
    const context = buildStationEditorContext_(viewerEmail);
    if (!context.viewer.canEditStationAssignments) {
      throw new Error('您沒有可修改的駐站收案配置。');
    }

    return {
      success: true,
      ...toStationEditorPayload_(context)
    };
  } catch (error) {
    console.error('讀取駐站收案配置資料失敗:', error);
    return buildStationEditorAccessDeniedResponse_(
      viewerEmail,
      error && error.message ? error.message : '無法讀取駐站收案配置。'
    );
  }
}

function saveStationAssignmentChanges(payload) {
  const viewerEmail = normalizeEmail_(getCurrentUserEmail());
  const lock = LockService.getScriptLock();
  let hasLock = false;

  try {
    lock.waitLock(10000);
    hasLock = true;

    const context = buildStationEditorContext_(viewerEmail);
    if (!context.viewer.canEditStationAssignments) {
      throw new Error('您沒有修改駐站收案配置的權限。');
    }

    const changes = normalizeStationEditorChanges_(payload);
    applyStationEditorChanges_(context, changes);

    const refreshedContext = buildStationEditorContext_(viewerEmail);
    if (!refreshedContext.viewer.canEditStationAssignments) {
      return buildStationEditorAccessDeniedResponse_(viewerEmail, '駐站收案配置已更新。', true);
    }

    return {
      success: true,
      message: '駐站收案配置已更新。',
      ...toStationEditorPayload_(refreshedContext)
    };
  } catch (error) {
    console.error('儲存駐站收案配置失敗:', error);
    return {
      success: false,
      viewer: {
        email: viewerEmail,
        canEditStationAssignments: false
      },
      message: error && error.message ? error.message : '無法儲存駐站收案配置。'
    };
  } finally {
    if (hasLock) lock.releaseLock();
  }
}

function createStationStaff(payload) {
  const viewerEmail = normalizeEmail_(getCurrentUserEmail());

  try {
    const context = buildStationEditorContext_(viewerEmail);
    if (!context.viewer.isStationManager) {
      throw new Error('您沒有新增收案人員的權限。');
    }

    const normalized = normalizeCreateStationStaffPayload_(payload);
    const station = context.stationByCode.get(normalizeOrgCode_(normalized.stationCode));
    if (!station) {
      throw new Error('找不到指定駐站。');
    }

    assertNoDuplicateStationAssignment_(context.stationAssignments, normalized.email, station.code, 0);

    const existingPerson = context.personnelByEmail.get(normalized.email);
    const personName = existingPerson && existingPerson.name
      ? String(existingPerson.name || '').trim()
      : normalized.name;

    if (!existingPerson) {
      context.personnelSheet.getRange(context.personnelSheet.getLastRow() + 1, 1, 1, 3).setValues([[
        normalized.email,
        personName,
        getPersonnelStatusForStation_(station.code)
      ]]);
    }

    context.assignmentSheet.getRange(context.assignmentSheet.getLastRow() + 1, 1, 1, 7).setValues([[
      normalized.email,
      personName,
      station.code,
      String(station.name || '').trim(),
      normalized.title,
      normalizeEmail_(station.managerEmail),
      String(station.managerName || '').trim()
    ]]);

    SpreadsheetApp.flush();

    return {
      success: true,
      message: '收案人員已新增。',
      ...toStationEditorPayload_(buildStationEditorContext_(viewerEmail))
    };
  } catch (error) {
    console.error('新增收案人員失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '無法新增收案人員。'
    };
  }
}

function createStationNode(payload) {
  const viewerEmail = normalizeEmail_(getCurrentUserEmail());

  try {
    const context = buildStationEditorContext_(viewerEmail);
    if (!context.viewer.isStationManager) {
      throw new Error('您沒有新增駐站的權限。');
    }

    const normalized = normalizeCreateStationNodePayload_(payload);
    const personnel = context.personnelByEmail.get(normalized.managerEmail);
    if (!personnel) {
      throw new Error('找不到指定的駐站管理員。');
    }
    if (context.stationByCode.has(normalized.code)) {
      throw new Error(`駐站代碼 ${normalized.code} 已存在。`);
    }
    const stationManagerOrgName = findOrgNameByCode_(context.orgSheet, 'GRP-CO');

    context.orgSheet.getRange(context.orgSheet.getLastRow() + 1, 1, 1, 9).setValues([[
      '行政',
      5,
      normalized.code,
      normalized.name,
      normalized.alias,
      'GRP-CO',
      normalized.managerEmail,
      String(personnel.name || '').trim(),
      normalized.isIsoCertified ? 'V' : ''
    ]]);

    const isExistingStationManager = context.stationManagerCandidates.some((item) => normalizeEmail_(item.email) === normalized.managerEmail);
    if (!isExistingStationManager) {
      const managerTemplate = context.allAssignments
        .filter((item) => normalizeEmail_(item.email) === normalized.managerEmail)
        .sort((a, b) => Number(a.rowIndex || 0) - Number(b.rowIndex || 0))[0] || null;

      context.assignmentSheet.getRange(context.assignmentSheet.getLastRow() + 1, 1, 1, 7).setValues([[
        normalized.managerEmail,
        String(personnel.name || '').trim(),
        'GRP-CO',
        stationManagerOrgName,
        '駐站管理員',
        managerTemplate ? normalizeEmail_(managerTemplate.managerEmail) : '',
        managerTemplate ? String(managerTemplate.managerName || '').trim() : ''
      ]]);
    }

    SpreadsheetApp.flush();

    return {
      success: true,
      message: '駐站已新增。',
      ...toStationEditorPayload_(buildStationEditorContext_(viewerEmail))
    };
  } catch (error) {
    console.error('新增駐站失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '無法新增駐站。'
    };
  }
}

function deleteStationNode(payload) {
  const viewerEmail = normalizeEmail_(getCurrentUserEmail());
  const lock = LockService.getScriptLock();
  let hasLock = false;

  try {
    lock.waitLock(10000);
    hasLock = true;

    const context = buildStationEditorContext_(viewerEmail);
    if (!context.viewer.isStationManager) {
      throw new Error('您沒有刪除駐站的權限。');
    }

    const normalized = normalizeDeleteStationNodePayload_(payload);
    const station = context.stationByCode.get(normalized.stationCode);
    if (!station) {
      throw new Error('找不到指定駐站。');
    }
    if (hasActiveStationStaffAssignments_(context.allAssignments, station.code)) {
      throw new Error('此駐站仍有收案人員，無法刪除。');
    }

    context.orgSheet.deleteRow(Number(station.rowIndex));
    SpreadsheetApp.flush();

    return {
      success: true,
      message: '駐站已刪除。',
      ...toStationEditorPayload_(buildStationEditorContext_(viewerEmail))
    };
  } catch (error) {
    console.error('刪除駐站失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '無法刪除駐站。'
    };
  } finally {
    if (hasLock) lock.releaseLock();
  }
}

// 3. 根據 Email 從人員主檔查姓名
function getUserNameByEmail(email) {
  try {
    const masterSheet = getRequiredSheet_(getMasterSpreadsheet_(), '人員主檔');
    const name = findPersonnelNameByEmail_(masterSheet, email);
    if (name) return name;
    return '查無此人';
  } catch (e) {
    console.error('讀取人員主檔失敗:', e);
    if (e && e.message === '未設定主檔ID') return '未設定主檔ID';
    if (e && e.message === '找不到人員主檔') return '找不到人員主檔';
    return '讀取失敗';
  }
}

function getMasterSpreadsheet_() {
  if (typeof ENV === 'undefined' || !ENV.MASTER_SHEET_ID || ENV.MASTER_SHEET_ID.includes('請在此填入')) {
    throw new Error('未設定主檔ID');
  }

  return SpreadsheetApp.openById(ENV.MASTER_SHEET_ID);
}

function getRequiredSheet_(spreadsheet, sheetName) {
  const sheet = spreadsheet.getSheetByName(sheetName);
  if (!sheet) {
    throw new Error(`找不到${sheetName}`);
  }
  return sheet;
}

function findPersonnelNameByEmail_(sheet, email) {
  const normalizedEmail = normalizeEmail_(email);
  if (!normalizedEmail) return '';

  const data = sheet.getDataRange().getDisplayValues();
  for (let i = 1; i < data.length; i += 1) {
    if (normalizeEmail_(data[i][0]) === normalizedEmail) {
      return String(data[i][1] || '').trim();
    }
  }

  return '';
}

function getAssignmentsByEmail_(sheet, email) {
  const normalizedEmail = normalizeEmail_(email);
  if (!normalizedEmail) return [];

  const rows = sheet.getDataRange().getDisplayValues();
  const assignments = [];
  for (let i = 1; i < rows.length; i += 1) {
    if (normalizeEmail_(rows[i][0]) !== normalizedEmail) continue;

    assignments.push({
      rowIndex: i + 1,
      email: rows[i][0],
      name: rows[i][1],
      orgCode: rows[i][2],
      orgName: rows[i][3],
      title: rows[i][4],
      managerEmail: rows[i][5]
    });
  }

  return assignments;
}

function buildUserAssignments_(sheet, email, stationByCode) {
  const assignments = getAssignmentsByEmail_(sheet, email);
  return buildUserAssignmentsFromRecords_(assignments, stationByCode);
}

function buildUserAssignmentsFromRecords_(assignments, stationByCode) {
  if (assignments.length === 0) return [];

  const assignmentTypeMap = buildAssignmentTypeMap_(assignments);
  return assignments
    .map((assignment) => {
      const station = stationByCode && typeof stationByCode.get === 'function'
        ? stationByCode.get(normalizeOrgCode_(assignment.orgCode))
        : null;
      return {
        type: assignmentTypeMap.get(getAssignmentIdentityKey_(assignment)) || '兼任',
        orgName: String(assignment.orgName || '').trim(),
        title: String(assignment.title || '').trim(),
        isIsoCertified: Boolean(station && station.isIsoCertified)
      };
    })
    .sort((a, b) => getAssignmentSortOrder_(a.type) - getAssignmentSortOrder_(b.type));
}

function buildHomeProfileContext_(viewerEmail) {
  const normalizedViewerEmail = normalizeEmail_(viewerEmail);
  if (!normalizedViewerEmail) {
    throw new Error('無法辨識目前登入帳號。');
  }

  const masterSS = getMasterSpreadsheet_();
  const personnelSheet = getRequiredSheet_(masterSS, STATION_EDITOR_CONFIG.personnelSheetName);
  const orgSheet = getRequiredSheet_(masterSS, STATION_EDITOR_CONFIG.orgSheetName);
  const assignmentSheet = getRequiredSheet_(masterSS, STATION_EDITOR_CONFIG.assignmentSheetName);

  const personnelRecords = readPersonnelRecords_(personnelSheet);
  const personnelByEmail = buildPersonnelMap_(personnelRecords);
  const stationNodes = readStationNodesFromSheet_(orgSheet);
  const stationByCode = new Map(stationNodes.map((item) => [normalizeOrgCode_(item.code), item]));
  const allAssignments = readAssignmentsFromSheet_(assignmentSheet);
  const viewerAssignments = allAssignments.filter((item) => normalizeEmail_(item.email) === normalizedViewerEmail);
  const visibleStationAssignments = allAssignments.filter((item) => (
    isStationOrgCode_(item.orgCode)
    && !isLegacyStationManagerAssignment_(item)
  ));
  const managedStations = stationNodes
    .filter((station) => normalizeEmail_(station.managerEmail) === normalizedViewerEmail)
    .map((station) => cloneManagedStationForProfile_(buildManagedStationCard_(station, visibleStationAssignments, personnelByEmail)));
  const selfAssignments = visibleStationAssignments
    .filter((item) => normalizeEmail_(item.email) === normalizedViewerEmail);
  const viewerRecord = personnelByEmail.get(normalizedViewerEmail) || {};
  const viewerName = String(
    viewerRecord.name
    || (viewerAssignments[0] && viewerAssignments[0].name)
    || ''
  ).trim();
  const canSeeEasterEgg = viewerAssignments.some((item) => isEasterEggAllowedOrgCode_(item.orgCode));

  return {
    viewer: {
      email: normalizedViewerEmail,
      name: viewerName,
      isStationManager: managedStations.length > 0,
      isStationStaff: selfAssignments.length > 0,
      canEditStationAssignments: managedStations.length > 0,
      canSeeEasterEgg
    },
    assignments: buildUserAssignmentsFromRecords_(viewerAssignments, stationByCode),
    managedStations
  };
}

function cloneManagedStationForProfile_(station) {
  return {
    code: station.code,
    name: station.name,
    isIsoCertified: Boolean(station.isIsoCertified),
    memberCount: Number(station.memberCount || 0),
    activeMemberCount: Number(station.activeMemberCount || 0),
    canDelete: Boolean(station.canDelete),
    warnings: Array.isArray(station.warnings) ? station.warnings.slice() : [],
    members: Array.isArray(station.members)
      ? station.members.map((member) => ({
          name: String(member.name || '').trim(),
          email: normalizeEmail_(member.email),
          title: String(member.title || '').trim(),
          managerName: String(member.managerName || '').trim()
        }))
      : []
  };
}

function buildStationEditorContext_(viewerEmail) {
  const normalizedViewerEmail = normalizeEmail_(viewerEmail);
  if (!normalizedViewerEmail) {
    throw new Error('無法辨識目前登入帳號。');
  }

  const masterSS = getMasterSpreadsheet_();
  const personnelSheet = getRequiredSheet_(masterSS, STATION_EDITOR_CONFIG.personnelSheetName);
  const orgSheet = getRequiredSheet_(masterSS, STATION_EDITOR_CONFIG.orgSheetName);
  const assignmentSheet = getRequiredSheet_(masterSS, STATION_EDITOR_CONFIG.assignmentSheetName);

  const personnelRecords = readPersonnelRecords_(personnelSheet);
  const personnelByEmail = buildPersonnelMap_(personnelRecords);
  const stationNodes = readStationNodesFromSheet_(orgSheet);
  const stationByCode = new Map(stationNodes.map((item) => [normalizeOrgCode_(item.code), item]));
  const allAssignments = readAssignmentsFromSheet_(assignmentSheet);
  const stationAssignments = allAssignments.filter((item) => isStationOrgCode_(item.orgCode));
  const visibleStationAssignments = stationAssignments.filter((item) => !isLegacyStationManagerAssignment_(item));

  const allStations = stationNodes
    .map((station) => buildManagedStationCard_(station, visibleStationAssignments, personnelByEmail));

  const managedStations = allStations
    .filter((station) => normalizeEmail_(station.managerEmail) === normalizedViewerEmail)
    .map((station) => ({ ...station, members: station.members.map((item) => ({ ...item })) }));

  const selfAssignments = visibleStationAssignments
    .filter((item) => normalizeEmail_(item.email) === normalizedViewerEmail)
    .map((item) => toStationAssignmentItem_(item, stationByCode.get(normalizeOrgCode_(item.orgCode))));

  const isStationManager = managedStations.length > 0;
  const isStationStaff = selfAssignments.length > 0;
  const canEditStationAssignments = isStationManager;
  const uniqueStationStaffMap = new Map();

  visibleStationAssignments.forEach((item) => {
    const emailKey = normalizeEmail_(item.email);
    if (!emailKey || uniqueStationStaffMap.has(emailKey)) return;
    uniqueStationStaffMap.set(emailKey, {
      email: emailKey,
      name: String(item.name || (personnelByEmail.get(emailKey) || {}).name || '').trim(),
      currentStations: []
    });
  });

  visibleStationAssignments.forEach((item) => {
    const emailKey = normalizeEmail_(item.email);
    const entry = uniqueStationStaffMap.get(emailKey);
    if (!entry) return;
    const stationName = String(item.orgName || (stationByCode.get(normalizeOrgCode_(item.orgCode)) || {}).name || '').trim();
    if (stationName && entry.currentStations.indexOf(stationName) === -1) {
      entry.currentStations.push(stationName);
    }
  });

  const stationStaffCandidates = Array.from(uniqueStationStaffMap.values())
    .map((item) => ({
      email: item.email,
      name: item.name,
      label: [item.name, item.email].filter(Boolean).join('｜'),
      currentStations: item.currentStations.slice().sort((a, b) => a.localeCompare(b, 'zh-Hant'))
    }))
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant'));

  const uniqueStationManagerMap = new Map();
  allAssignments.forEach((assignment) => {
    const managerEmail = normalizeEmail_(assignment.email);
    const orgCode = normalizeOrgCode_(assignment.orgCode);
    const title = String(assignment.title || '').trim();
    if (!managerEmail || uniqueStationManagerMap.has(managerEmail)) return;
    if (orgCode !== 'GRP-CO' || title !== '駐站管理員') return;

    const person = personnelByEmail.get(managerEmail) || {};
    const managerName = String(assignment.name || person.name || '').trim();
    uniqueStationManagerMap.set(managerEmail, {
      email: managerEmail,
      name: managerName,
      label: [managerName, managerEmail].filter(Boolean).join('｜')
    });
  });

  const stationManagerCandidates = Array.from(uniqueStationManagerMap.values())
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant'));

  const personnelOptions = personnelRecords
    .map((item) => ({
      email: item.email,
      name: String(item.name || '').trim(),
      status: String(item.status || '').trim(),
      label: [String(item.name || '').trim(), item.email].filter(Boolean).join('｜')
    }))
    .sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant'));

  const stationOptions = stationNodes
    .map((station) => ({
      code: station.code,
      name: station.name,
      isIsoCertified: Boolean(station.isIsoCertified),
      managerEmail: station.managerEmail,
      managerName: station.managerName
    }))
    .sort((a, b) => String(a.name || a.code).localeCompare(String(b.name || b.code), 'zh-Hant'));

  const viewerRecord = personnelByEmail.get(normalizedViewerEmail) || { email: normalizedViewerEmail, name: '' };

  return {
    viewer: {
      email: normalizedViewerEmail,
      name: String(viewerRecord.name || '').trim(),
      isStationManager,
      isStationStaff,
      canEditStationAssignments
    },
    allStations,
    managedStations,
    selfAssignments: selfAssignments.sort((a, b) => String(a.stationName || a.orgCode).localeCompare(String(b.stationName || b.orgCode), 'zh-Hant')),
    stationOptions,
    stationStaffCandidates,
    stationManagerCandidates,
    personnelOptions,
    personnelByEmail,
    stationByCode,
    allAssignments,
    stationAssignments,
    personnelSheet,
    assignmentSheet,
    orgSheet
  };
}

function toStationEditorPayload_(context) {
  return {
    viewer: context.viewer,
    allStations: context.allStations,
    managedStations: context.managedStations,
    selfAssignments: context.selfAssignments,
    stationOptions: context.stationOptions,
    stationStaffCandidates: context.stationStaffCandidates,
    stationManagerCandidates: context.stationManagerCandidates,
    personnelOptions: context.personnelOptions
  };
}

function buildStationEditorAccessDeniedResponse_(viewerEmail, message, success) {
  return {
    success: Boolean(success),
    viewer: {
      email: normalizeEmail_(viewerEmail),
      name: '',
      isStationManager: false,
      isStationStaff: false,
      canEditStationAssignments: false
    },
    allStations: [],
    managedStations: [],
    selfAssignments: [],
    stationOptions: [],
    stationStaffCandidates: [],
    stationManagerCandidates: [],
    personnelOptions: [],
    message: String(message || '您沒有可修改的駐站收案配置。').trim()
  };
}

function readPersonnelRecords_(sheet) {
  const rows = sheet.getDataRange().getDisplayValues();
  const records = [];

  for (let i = 1; i < rows.length; i += 1) {
    const email = normalizeEmail_(rows[i][0]);
    if (!email) continue;
    records.push({
      email,
      name: String(rows[i][1] || '').trim(),
      status: String(rows[i][2] || '').trim()
    });
  }

  return records;
}

function buildPersonnelMap_(personnelRecords) {
  const map = new Map();
  personnelRecords.forEach((item) => {
    map.set(normalizeEmail_(item.email), item);
  });
  return map;
}

function readAssignmentsFromSheet_(sheet) {
  const rows = sheet.getDataRange().getDisplayValues();
  const assignments = [];

  for (let i = 1; i < rows.length; i += 1) {
    const email = normalizeEmail_(rows[i][0]);
    if (!email) continue;
    assignments.push({
      rowIndex: i + 1,
      email,
      name: String(rows[i][1] || '').trim(),
      orgCode: String(rows[i][2] || '').trim(),
      orgName: String(rows[i][3] || '').trim(),
      title: String(rows[i][4] || '').trim(),
      managerEmail: normalizeEmail_(rows[i][5]),
      managerName: String(rows[i][6] || '').trim()
    });
  }

  return assignments;
}

function readStationNodesFromSheet_(sheet) {
  const rows = sheet.getDataRange().getDisplayValues();
  const stationNodes = [];

  for (let i = 1; i < rows.length; i += 1) {
    const code = String(rows[i][2] || '').trim();
    if (!isStationOrgCode_(code)) continue;
    stationNodes.push({
      rowIndex: i + 1,
      type: String(rows[i][0] || '').trim(),
      level: Number(rows[i][1] || 0),
      code,
      name: String(rows[i][3] || '').trim(),
      alias: String(rows[i][4] || '').trim(),
      parentCode: String(rows[i][5] || '').trim(),
      managerEmail: normalizeEmail_(rows[i][6]),
      managerName: String(rows[i][7] || '').trim(),
      isIsoCertified: String(rows[i][8] || '').trim() === 'V'
    });
  }

  return stationNodes;
}

function buildManagedStationCard_(station, stationAssignments, personnelByEmail) {
  const members = stationAssignments
    .filter((item) => normalizeOrgCode_(item.orgCode) === normalizeOrgCode_(station.code))
    .map((item) => {
      const person = personnelByEmail.get(normalizeEmail_(item.email)) || {};
      return toStationAssignmentItem_({
        ...item,
        name: item.name || person.name || ''
      }, station);
    })
    .sort((a, b) => String(a.name || a.email).localeCompare(String(b.name || b.email), 'zh-Hant'));
  const managerEmail = normalizeEmail_(station.managerEmail);
  const hasManagerMismatch = Boolean(managerEmail) && members.some((item) => normalizeEmail_(item.managerEmail) !== managerEmail);

  return {
    code: station.code,
    name: station.name,
    isIsoCertified: Boolean(station.isIsoCertified),
    managerEmail: station.managerEmail,
    managerName: station.managerName,
    memberCount: members.length,
    activeMemberCount: countActiveStationStaffAssignments_(members),
    canDelete: countActiveStationStaffAssignments_(members) === 0,
    warnings: hasManagerMismatch ? ['部分成員主管資訊與駐站負責人不一致'] : [],
    members
  };
}

function toStationAssignmentItem_(assignment, station) {
  return {
    rowIndex: Number(assignment.rowIndex || 0),
    email: normalizeEmail_(assignment.email),
    name: String(assignment.name || '').trim(),
    orgCode: String(assignment.orgCode || '').trim(),
    stationCode: String(assignment.orgCode || '').trim(),
    stationName: String(assignment.orgName || (station && station.name) || '').trim(),
    isIsoCertified: Boolean(station && station.isIsoCertified),
    title: String(assignment.title || '').trim(),
    managerEmail: normalizeEmail_(assignment.managerEmail || (station && station.managerEmail)),
    managerName: String(assignment.managerName || (station && station.managerName) || '').trim()
  };
}

function normalizeStationEditorChanges_(payload) {
  const changes = payload && Array.isArray(payload.changes) ? payload.changes : null;
  if (!changes || changes.length === 0) {
    throw new Error('沒有可儲存的駐站異動。');
  }

  return changes.map((item) => ({
    action: String(item && item.action || '').trim().toLowerCase(),
    rowIndex: Number(item && item.rowIndex || 0),
    stationCode: normalizeOrgCode_(item && item.stationCode),
    targetEmail: normalizeEmail_(item && item.targetEmail),
    targetManagerEmail: normalizeEmail_(item && item.targetManagerEmail)
  }));
}

function applyStationEditorChanges_(context, changes) {
  const assignmentSheet = context.assignmentSheet;
  const orgSheet = context.orgSheet;
  const stationByCode = context.stationByCode;
  const viewerEmail = normalizeEmail_(context.viewer.email);
  const viewerIsStationManager = Boolean(context.viewer && context.viewer.isStationManager);
  const candidateEmailSet = new Set(context.stationStaffCandidates.map((item) => normalizeEmail_(item.email)));
  const stationManagerCandidateSet = new Set(context.stationManagerCandidates.map((item) => normalizeEmail_(item.email)));
  const baseAssignments = context.allAssignments.map((item) => ({ ...item }));
  const rowsByIndex = new Map(baseAssignments.map((item) => [Number(item.rowIndex), item]));
  const simulator = baseAssignments.map((item) => ({ ...item }));
  const deletes = new Set();
  const updates = [];
  const appends = [];
  const orgUpdates = new Map();
  let nextVirtualRowIndex = -1;

  changes.forEach((change) => {
    validateStationEditorChange_(change);

    if (change.action === 'delete') {
      const target = getAssignmentByRowIndex_(simulator, change.rowIndex);
      if (!target) throw new Error(`找不到要刪除的駐站職務列：${change.rowIndex}`);
      assertCanDeleteStationAssignment_(target, viewerEmail, viewerIsStationManager);
      removeAssignmentByRowIndex_(simulator, change.rowIndex);
      deletes.add(change.rowIndex);
      return;
    }

    if (change.action === 'move') {
      const target = getAssignmentByRowIndex_(simulator, change.rowIndex);
      if (!target) throw new Error(`找不到要移動的駐站職務列：${change.rowIndex}`);
      const station = stationByCode.get(change.stationCode);
      if (!station) throw new Error(`找不到目標駐站：${change.stationCode}`);
      assertCanMoveStationAssignment_(target, station, viewerEmail, viewerIsStationManager);
      assertNoDuplicateStationAssignment_(simulator, target.email, station.code, change.rowIndex);

      target.orgCode = station.code;
      target.orgName = station.name;
      target.managerEmail = normalizeEmail_(station.managerEmail);
      target.managerName = String(station.managerName || '').trim();

      if (!deletes.has(change.rowIndex)) {
        updates.push({ ...target });
      }
      return;
    }

    if (change.action === 'add') {
      const station = stationByCode.get(change.stationCode);
      if (!station) throw new Error(`找不到目標駐站：${change.stationCode}`);
      const targetEmail = normalizeEmail_(change.targetEmail || viewerEmail);
      assertCanAddStationAssignment_(targetEmail, station, viewerEmail, viewerIsStationManager, candidateEmailSet);
      assertNoDuplicateStationAssignment_(simulator, targetEmail, station.code, 0);

      const template = getStationAssignmentTemplate_(baseAssignments, targetEmail);
      if (!template) {
        throw new Error(`找不到 ${targetEmail} 的既有站務職務模板，無法新增。`);
      }

      const appended = {
        rowIndex: nextVirtualRowIndex,
        email: targetEmail,
        name: String(template.name || '').trim(),
        orgCode: station.code,
        orgName: station.name,
        title: String(template.title || '').trim(),
        managerEmail: normalizeEmail_(station.managerEmail),
        managerName: String(station.managerName || '').trim()
      };
      nextVirtualRowIndex -= 1;
      simulator.push(appended);
      appends.push(appended);
      return;
    }

    if (change.action === 'reassign_manager') {
      if (!context.viewer.isStationManager) {
        throw new Error('只有駐站管理員可以調整駐站管理員歸屬。');
      }

      const station = stationByCode.get(change.stationCode);
      if (!station) throw new Error(`找不到目標駐站：${change.stationCode}`);

      const targetManagerEmail = normalizeEmail_(change.targetManagerEmail);
      if (!targetManagerEmail) throw new Error('缺少目標駐站管理員。');
      if (!stationManagerCandidateSet.has(targetManagerEmail)) {
        throw new Error('只能指派給既有駐站管理員。');
      }

      if (normalizeEmail_(station.managerEmail) === targetManagerEmail) {
        return;
      }

      const targetManager = context.personnelByEmail.get(targetManagerEmail)
        || context.stationManagerCandidates.find((item) => normalizeEmail_(item.email) === targetManagerEmail)
        || null;
      if (!targetManager) {
        throw new Error(`找不到目標駐站管理員：${targetManagerEmail}`);
      }

      station.managerEmail = targetManagerEmail;
      station.managerName = String(targetManager.name || '').trim();
      orgUpdates.set(normalizeOrgCode_(station.code), {
        rowIndex: Number(station.rowIndex),
        managerEmail: targetManagerEmail,
        managerName: String(targetManager.name || '').trim()
      });

      simulator.forEach((item) => {
        if (normalizeOrgCode_(item.orgCode) !== normalizeOrgCode_(station.code)) return;
        item.managerEmail = targetManagerEmail;
        item.managerName = String(targetManager.name || '').trim();
        if (Number(item.rowIndex) > 0 && !deletes.has(item.rowIndex)) {
          updates.push({ ...item });
        }
      });
      return;
    }

    throw new Error(`不支援的異動類型：${change.action}`);
  });

  Array.from(orgUpdates.values()).forEach((item) => {
    writeOrgManagerRow_(orgSheet, item.rowIndex, item.managerEmail, item.managerName);
  });

  const finalizedUpdates = dedupeUpdatesByRowIndex_(updates).filter((item) => Number(item.rowIndex) > 0 && !deletes.has(item.rowIndex));
  finalizedUpdates.forEach((item) => {
    const baseRow = rowsByIndex.get(Number(item.rowIndex));
    if (!baseRow) throw new Error(`找不到要更新的駐站職務列：${item.rowIndex}`);
    writeAssignmentRow_(assignmentSheet, item.rowIndex, item);
  });

  if (appends.length > 0) {
    const rows = appends.map((item) => toAssignmentSheetRowValues_(item));
    assignmentSheet.getRange(assignmentSheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  }

  Array.from(deletes)
    .sort((a, b) => b - a)
    .forEach((rowIndex) => {
      assignmentSheet.deleteRow(rowIndex);
    });

  SpreadsheetApp.flush();
}

function validateStationEditorChange_(change) {
  if (!change.action) throw new Error('異動缺少 action。');
  if (['move', 'delete'].includes(change.action) && !change.rowIndex) {
    throw new Error(`異動 ${change.action} 缺少 rowIndex。`);
  }
  if (['move', 'add', 'reassign_manager'].includes(change.action) && !change.stationCode) {
    throw new Error(`異動 ${change.action} 缺少 stationCode。`);
  }
  if (change.action === 'reassign_manager' && !change.targetManagerEmail) {
    throw new Error('異動 reassign_manager 缺少 targetManagerEmail。');
  }
}

function assertCanDeleteStationAssignment_(assignment, viewerEmail, viewerIsStationManager) {
  if (viewerIsStationManager) return;
  throw new Error('您沒有刪除此駐站收案配置的權限。');
}

function assertCanMoveStationAssignment_(assignment, targetStation, viewerEmail, viewerIsStationManager) {
  if (viewerIsStationManager) return;
  throw new Error('您沒有搬移此駐站收案配置的權限。');
}

function assertCanAddStationAssignment_(targetEmail, station, viewerEmail, viewerIsStationManager, candidateEmailSet) {
  if (!candidateEmailSet.has(targetEmail)) {
    throw new Error('只能新增既有站務人員到駐站。');
  }

  if (viewerIsStationManager) return;
  throw new Error('您沒有新增此駐站收案配置的權限。');
}

function assertNoDuplicateStationAssignment_(assignments, email, orgCode, excludedRowIndex) {
  const duplicateExists = assignments.some((item) => {
    if (excludedRowIndex && Number(item.rowIndex) === Number(excludedRowIndex)) return false;
    return normalizeEmail_(item.email) === normalizeEmail_(email)
      && normalizeOrgCode_(item.orgCode) === normalizeOrgCode_(orgCode);
  });

  if (duplicateExists) {
    throw new Error('同一位收案人員不可重複配置到同一個駐站。');
  }
}

function getStationAssignmentTemplate_(assignments, email) {
  return assignments
    .filter((item) => normalizeEmail_(item.email) === normalizeEmail_(email) && isStationOrgCode_(item.orgCode))
    .sort((a, b) => Number(a.rowIndex || 0) - Number(b.rowIndex || 0))[0] || null;
}

function getAssignmentByRowIndex_(assignments, rowIndex) {
  return assignments.find((item) => Number(item.rowIndex) === Number(rowIndex)) || null;
}

function removeAssignmentByRowIndex_(assignments, rowIndex) {
  const index = assignments.findIndex((item) => Number(item.rowIndex) === Number(rowIndex));
  if (index !== -1) assignments.splice(index, 1);
}

function dedupeUpdatesByRowIndex_(updates) {
  const byRowIndex = new Map();
  updates.forEach((item) => {
    byRowIndex.set(Number(item.rowIndex), item);
  });
  return Array.from(byRowIndex.values());
}

function normalizeCreateStationStaffPayload_(payload) {
  const email = normalizeEmail_(payload && payload.email);
  const stationCode = normalizeOrgCode_(payload && payload.stationCode);
  const name = String(payload && payload.name || '').trim();

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('請輸入有效的 Email。');
  }
  if (!name) {
    throw new Error('請輸入姓名。');
  }
  if (!stationCode) {
    throw new Error('請選擇駐站。');
  }

  return { email, name, stationCode, title: '收案人員' };
}

function normalizeCreateStationNodePayload_(payload) {
  const stationType = String(payload && payload.stationType || '').trim().toLowerCase() === 'external' ? 'external' : 'general';
  const suffix = String(payload && payload.suffix || '').trim().toUpperCase();
  const name = String(payload && payload.name || '').trim();
  const alias = String(payload && payload.alias || '').trim();
  const managerEmail = normalizeEmail_(payload && payload.managerEmail);
  const isIsoCertified = Boolean(payload && payload.isIsoCertified);

  if (!suffix || !/^[A-Z0-9]+$/.test(suffix)) {
    throw new Error('駐站代碼尾碼只能輸入英文字母與數字。');
  }
  if (!name) {
    throw new Error('請輸入駐站中文名稱。');
  }
  if (!managerEmail) {
    throw new Error('請選擇駐站管理員。');
  }

  return {
    stationType,
    suffix,
    name,
    alias,
    managerEmail,
    isIsoCertified,
    code: buildStationCode_(stationType, suffix)
  };
}

function normalizeDeleteStationNodePayload_(payload) {
  const stationCode = normalizeOrgCode_(payload && payload.stationCode);
  if (!stationCode || !isStationOrgCode_(stationCode)) {
    throw new Error('請提供有效的駐站代碼。');
  }
  return { stationCode };
}

function buildStationCode_(stationType, suffix) {
  return stationType === 'external'
    ? `GRP-CO-EX-${String(suffix || '').trim().toUpperCase()}`
    : `GRP-CO-${String(suffix || '').trim().toUpperCase()}`;
}

function getPersonnelStatusForStation_(stationCode) {
  return normalizeOrgCode_(stationCode).startsWith('GRP-CO-EX-') ? '委外廠商' : '在勤';
}

function findOrgNameByCode_(sheet, orgCode) {
  const normalizedCode = normalizeOrgCode_(orgCode);
  const rows = sheet.getDataRange().getDisplayValues();
  for (let i = 1; i < rows.length; i += 1) {
    if (normalizeOrgCode_(rows[i][2]) === normalizedCode) {
      return String(rows[i][3] || '').trim() || normalizedCode;
    }
  }
  return normalizedCode;
}

function countActiveStationStaffAssignments_(assignments) {
  return (Array.isArray(assignments) ? assignments : [])
    .filter((item) => !isLegacyStationManagerAssignment_(item))
    .length;
}

function hasActiveStationStaffAssignments_(assignments, stationCode) {
  return (Array.isArray(assignments) ? assignments : []).some((item) => (
    normalizeOrgCode_(item.orgCode) === normalizeOrgCode_(stationCode)
    && !isLegacyStationManagerAssignment_(item)
  ));
}

function isLegacyStationManagerAssignment_(assignment) {
  return String(assignment && assignment.title || '').trim() === '駐站管理員';
}

function writeAssignmentRow_(sheet, rowIndex, assignment) {
  sheet.getRange(rowIndex, 1, 1, 7).setValues([toAssignmentSheetRowValues_(assignment)]);
}

function writeOrgManagerRow_(sheet, rowIndex, managerEmail, managerName) {
  sheet.getRange(rowIndex, 7, 1, 2).setValues([[
    normalizeEmail_(managerEmail),
    String(managerName || '').trim()
  ]]);
}

function toAssignmentSheetRowValues_(assignment) {
  return [
    normalizeEmail_(assignment.email),
    String(assignment.name || '').trim(),
    String(assignment.orgCode || '').trim(),
    String(assignment.orgName || '').trim(),
    String(assignment.title || '').trim(),
    normalizeEmail_(assignment.managerEmail),
    String(assignment.managerName || '').trim()
  ];
}

function buildAssignmentTypeMap_(assignments) {
  const groupedAssignments = new Map();
  const typeMap = new Map();

  assignments.forEach((item) => {
    const emailKey = normalizeEmail_(item.email);
    if (!groupedAssignments.has(emailKey)) groupedAssignments.set(emailKey, []);
    groupedAssignments.get(emailKey).push(item);
  });

  groupedAssignments.forEach((personAssignments) => {
    const primaryMode = getPrimaryAssignmentMode_(personAssignments);
    const duplicateOrgCodeTypeMap = buildDuplicateOrgCodeTypeMap_(personAssignments, primaryMode);
    const primaryAssignments = isExplicitPrimaryKind_(primaryMode)
      ? personAssignments.filter((item) => classifyAssignmentKind_(item.orgCode) === primaryMode)
      : [];
    const primaryManagerEmails = new Set(
      primaryAssignments
        .map((item) => normalizeEmail_(item.managerEmail))
        .filter(Boolean)
    );

    personAssignments.forEach((item) => {
      const itemKey = getAssignmentIdentityKey_(item);
      const itemKind = classifyAssignmentKind_(item.orgCode);
      const managerEmail = normalizeEmail_(item.managerEmail);
      const duplicateType = duplicateOrgCodeTypeMap.get(itemKey);

      if (duplicateType) {
        typeMap.set(itemKey, duplicateType);
        return;
      }

      if (isFallbackPrimaryMode_(primaryMode)) {
        typeMap.set(itemKey, '主職');
        return;
      }

      if (isExplicitPrimaryKind_(primaryMode) && itemKind === primaryMode) {
        typeMap.set(itemKey, '主職');
        return;
      }

      if (!primaryMode) {
        typeMap.set(itemKey, '兼任');
        return;
      }

      if (isExplicitPrimaryKind_(primaryMode) && isTfAssignment_(item.orgCode)) {
        if (!managerEmail || primaryManagerEmails.size === 0) {
          typeMap.set(itemKey, '兼任');
          return;
        }
        typeMap.set(itemKey, primaryManagerEmails.has(managerEmail) ? '兼任' : '矩陣兼任');
        return;
      }

      if (!managerEmail || primaryManagerEmails.size === 0) {
        typeMap.set(itemKey, '兼任');
        return;
      }

      typeMap.set(itemKey, primaryManagerEmails.has(managerEmail) ? '垂直兼任' : '矩陣兼任');
    });
  });

  return typeMap;
}

function buildDuplicateOrgCodeTypeMap_(personAssignments, primaryMode) {
  if (!isExplicitPrimaryKind_(primaryMode)) return new Map();

  const assignmentsByOrgCode = new Map();
  const duplicateTypeMap = new Map();

  personAssignments.forEach((item) => {
    if (classifyAssignmentKind_(item.orgCode) !== primaryMode) return;
    const orgCodeKey = String(item.orgCode || '').trim().toUpperCase();
    if (!orgCodeKey) return;
    if (!assignmentsByOrgCode.has(orgCodeKey)) assignmentsByOrgCode.set(orgCodeKey, []);
    assignmentsByOrgCode.get(orgCodeKey).push(item);
  });

  assignmentsByOrgCode.forEach((orgAssignments) => {
    if (orgAssignments.length < 2) return;

    const leaderAssignments = orgAssignments.filter((item) => titleContainsLeaderKeyword_(item.title));
    if (leaderAssignments.length !== 1) return;

    const primaryKey = getAssignmentIdentityKey_(leaderAssignments[0]);
    orgAssignments.forEach((item) => {
      const itemKey = getAssignmentIdentityKey_(item);
      duplicateTypeMap.set(itemKey, itemKey === primaryKey ? '主職' : '垂直兼任');
    });
  });

  return duplicateTypeMap;
}

function getPrimaryAssignmentMode_(personAssignments) {
  if (personAssignments.some((item) => classifyAssignmentKind_(item.orgCode) === 'PRE')) return 'PRE';
  if (personAssignments.some((item) => classifyAssignmentKind_(item.orgCode) === 'CEO')) return 'CEO';
  if (personAssignments.some((item) => classifyAssignmentKind_(item.orgCode) === 'DEPT')) return 'DEPT';
  if (personAssignments.some((item) => classifyAssignmentKind_(item.orgCode) === 'GRP')) return 'GRP';

  const managerEmails = personAssignments.map((item) => normalizeEmail_(item.managerEmail));
  const nonEmptyManagerEmails = [...new Set(managerEmails.filter(Boolean))];
  if (nonEmptyManagerEmails.length === 1) return 'FALLBACK_SINGLE_MANAGER';
  if (managerEmails.length > 0 && managerEmails.every((managerEmail) => !managerEmail)) return 'FALLBACK_NO_MANAGER';

  return null;
}

function classifyAssignmentKind_(orgCode) {
  const normalized = String(orgCode || '').trim().toUpperCase();
  if (normalized === 'PRE') return 'PRE';
  if (normalized === 'CEO') return 'CEO';
  if (normalized.startsWith('DEPT-')) return 'DEPT';
  if (normalized.startsWith('GRP-')) return 'GRP';
  return 'OTHER';
}

function isExplicitPrimaryKind_(primaryMode) {
  return primaryMode === 'PRE'
    || primaryMode === 'CEO'
    || primaryMode === 'DEPT'
    || primaryMode === 'GRP';
}

function isFallbackPrimaryMode_(primaryMode) {
  return primaryMode === 'FALLBACK_SINGLE_MANAGER'
    || primaryMode === 'FALLBACK_NO_MANAGER';
}

function isTfAssignment_(orgCode) {
  return String(orgCode || '').trim().toUpperCase().startsWith('TF-');
}

function titleContainsLeaderKeyword_(title) {
  return String(title || '').trim().includes('長');
}

function getAssignmentIdentityKey_(assignment) {
  return [
    normalizeEmail_(assignment.email),
    String(assignment.orgCode || '').trim().toUpperCase(),
    String(assignment.title || '').trim(),
    normalizeEmail_(assignment.managerEmail),
    String(assignment.rowIndex || '')
  ].join('||');
}

function getAssignmentSortOrder_(type) {
  const orderMap = {
    主職: 1,
    垂直兼任: 2,
    兼任: 3,
    矩陣兼任: 4
  };
  return orderMap[type] || 99;
}

function normalizeEmail_(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeCurrentUserProfilePayload_(payload) {
  return {
    videoTitle: String(payload && payload.videoTitle || '').trim()
  };
}

function getCourseCompletionStatus_(userEmail, videoTitle) {
  const normalizedUserEmail = normalizeEmail_(userEmail);
  const normalizedVideoTitle = String(videoTitle || '').trim();
  if (!normalizedUserEmail || !normalizedVideoTitle) {
    return buildTrainingStatusSummary_('not_attempted');
  }

  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const migrated = normalizedVideoTitle === LEGACY_LEARNER_COURSE.title
    ? getMigratedLegacyCourse_(spreadsheet) : null;
  const attempts = migrated
    ? readCourseLearningStates_(spreadsheet, migrated, readCourseLearningData_(spreadsheet, {
      courseId: LEGACY_LEARNER_COURSE.courseId, email: normalizedUserEmail
    })).get(normalizedUserEmail)?.attempts || []
    : readCourseAttemptRows_(spreadsheet, normalizedUserEmail, normalizedVideoTitle).map((row) => ({
      passed: String(row[5] || '').trim() === '通過',
      date: String(row[0] || '').trim()
    }));
  const attemptCount = attempts.length;
  const passes = attempts.filter((attempt) => attempt.passed);
  const passedDates = passes.map((attempt) => attempt.date).filter(Boolean);
  const latestPassedAt = passedDates.length ? passedDates[passedDates.length - 1] : '';

  if (passes.length) {
    return buildTrainingStatusSummary_('passed', {
      attemptCount,
      latestPassedAt
    });
  }
  if (attemptCount > 0) {
    return buildTrainingStatusSummary_('attempted_not_passed', { attemptCount });
  }
  return buildTrainingStatusSummary_('not_attempted');
}

function readCourseAttemptRows_(spreadsheet, email, title) {
  const sheet = spreadsheet.getSheetByName(QUIZ_CONFIG.trainingRecordSheetName);
  const count = sheet ? sheet.getLastRow() - 1 : 0;
  if (count < 1) return [];
  return sheet.getRange(2, 1, count, 6).getDisplayValues().filter((row) =>
    normalizeEmail_(row[2]) === email && String(row[3] || '').trim() === title);
}

function buildTrainingStatusSummary_(state, options) {
  const normalizedState = String(state || '').trim() || 'not_attempted';
  const attemptCount = Number(options && options.attemptCount || 0);
  const latestPassedAt = String(options && options.latestPassedAt || '').trim();
  const labelMap = {
    passed: '已完成課程｜已通過測驗',
    attempted_not_passed: '尚未完成課程｜已有測驗紀錄但尚未通過',
    not_attempted: '尚未完成課程｜尚無測驗通過紀錄'
  };

  return {
    state: labelMap[normalizedState] ? normalizedState : 'not_attempted',
    hasPassed: normalizedState === 'passed',
    label: labelMap[normalizedState] || labelMap.not_attempted,
    attemptCount,
    latestPassedAt
  };
}

function getEasterEggAllowedOrgCodes_() {
  if (typeof ENV === 'undefined' || !Array.isArray(ENV.EASTER_EGG_ALLOWED_ORG_CODES)) {
    return [];
  }
  return ENV.EASTER_EGG_ALLOWED_ORG_CODES
    .map((item) => normalizeOrgCode_(item))
    .filter(Boolean);
}

function isEasterEggAllowedOrgCode_(orgCode) {
  const normalizedOrgCode = normalizeOrgCode_(orgCode);
  if (!normalizedOrgCode) return false;
  return getEasterEggAllowedOrgCodes_().includes(normalizedOrgCode);
}

function normalizeOrgCode_(value) {
  return String(value || '').trim().toUpperCase();
}

function isStationOrgCode_(orgCode) {
  return normalizeOrgCode_(orgCode).startsWith(STATION_EDITOR_CONFIG.stationCodePrefix);
}

function getQuizQuestions() {
  return runLegacyCourseWrite_(loadLegacyQuizQuestions_);
}

function loadLegacyQuizQuestions_() {
  try {
    ensureSheetHeaders_();
    const questionBank = loadQuestionBank_();
    const selectedQuestions = selectQuestions_(questionBank, QUIZ_CONFIG.questionCount);
    const attemptId = Utilities.getUuid();

    CacheService.getScriptCache().put(
      getAttemptCacheKey_(attemptId),
      JSON.stringify(selectedQuestions),
      QUIZ_CONFIG.cacheSeconds
    );

    return {
      success: true,
      attemptId,
      questionCount: QUIZ_CONFIG.questionCount,
      passingScore: QUIZ_CONFIG.passingScore,
      questions: selectedQuestions.map(toQuestionPayload_)
    };
  } catch (error) {
    console.error('載入題庫失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '題庫載入失敗，請聯繫系統管理員。'
    };
  }
}

function submitQuizAttempt(payload) {
  return runLegacyCourseWrite_(() => submitLegacyQuizAttempt_(payload));
}

function submitLegacyQuizAttempt_(payload) {
  try {
    ensureSheetHeaders_();
    validateQuizPayload_(payload);

    let email = String(payload.userEmail || '').trim();
    if (payload && payload.authContext && payload.authContext.isShadowAuth) {
      try {
        const authUser = resolveAuthenticatedUser_(payload, payload.videoTitle);
        if (authUser && authUser.email) {
          email = authUser.email;
        }
      } catch (e) {
        console.warn('submitQuizAttempt 解析 authContext 失敗:', e);
      }
    }

    const attemptQuestions = getAttemptQuestions_(payload.attemptId);
    const answerMap = normalizeAnswers_(payload.answers);
    const gradingResult = gradeAnswers_(attemptQuestions, answerMap);
    const userName = getUserNameByEmail(email);
    const timestamp = new Date();

    writeTrainingRecord_({
      timestamp,
      attemptId: payload.attemptId,
      userName,
      userEmail: email,
      videoTitle: payload.videoTitle,
      score: gradingResult.score,
      isPassed: gradingResult.isPassed
    });

    writeAnswerRecords_({
      timestamp,
      attemptId: payload.attemptId,
      userName,
      userEmail: email,
      videoTitle: payload.videoTitle,
      gradedQuestions: gradingResult.gradedQuestions
    });

    return {
      success: true,
      score: gradingResult.score,
      isPassed: gradingResult.isPassed,
      passingScore: QUIZ_CONFIG.passingScore
    };
  } catch (error) {
    console.error('送出測驗失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '系統發生錯誤，無法儲存測驗紀錄。'
    };
  }
}

function getTrainingProgress(payload) {
  try {
    if (payload && payload.authContext && payload.authContext.isShadowAuth) {
      try {
        const authUser = resolveAuthenticatedUser_(payload, payload.videoTitle);
        if (authUser && authUser.email) {
          payload.userEmail = authUser.email;
        }
      } catch (e) {}
    }
    const normalized = normalizeProgressPayload_(payload, { requireProgressData: false });
    const progressSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(QUIZ_CONFIG.progressSheetName);
    const progressRow = findProgressRow_(progressSheet, normalized.userEmail, normalized.videoId);

    if (!progressRow) {
      return { success: true, progress: null };
    }

    return {
      success: true,
      progress: {
        userEmail: progressRow.userEmail,
        videoTitle: progressRow.videoTitle,
        videoId: progressRow.videoId,
        watchedRanges: progressRow.watchedRanges,
        watchedSecondsCount: progressRow.watchedSecondsCount,
        lastPlaybackPosition: progressRow.lastPlaybackPosition,
        updatedAt: progressRow.updatedAt,
        sourceVersion: progressRow.sourceVersion
      }
    };
  } catch (error) {
    console.error('讀取觀看進度失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '無法載入觀看進度。'
    };
  }
}

function syncTrainingProgress(payload) {
  return runLegacyCourseWrite_(() => syncLegacyTrainingProgress_(payload));
}

function syncLegacyTrainingProgress_(payload) {
  try {
    ensureSheetHeaders_();
    if (payload && payload.authContext && payload.authContext.isShadowAuth) {
      try {
        const authUser = resolveAuthenticatedUser_(payload, payload.videoTitle);
        if (authUser && authUser.email) {
          payload.userEmail = authUser.email;
        }
      } catch (e) {}
    }
    const normalized = normalizeProgressPayload_(payload, { requireProgressData: true });
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const progressSheet = ss.getSheetByName(QUIZ_CONFIG.progressSheetName);
    const existing = findProgressRow_(progressSheet, normalized.userEmail, normalized.videoId);

    if (existing && compareIsoTimestamps_(normalized.updatedAt, existing.updatedAt) < 0) {
      return {
        success: true,
        skipped: true,
        progress: {
          userEmail: existing.userEmail,
          videoTitle: existing.videoTitle,
          videoId: existing.videoId,
          watchedRanges: existing.watchedRanges,
          watchedSecondsCount: existing.watchedSecondsCount,
          lastPlaybackPosition: existing.lastPlaybackPosition,
          updatedAt: existing.updatedAt,
          sourceVersion: existing.sourceVersion
        }
      };
    }

    const rowValues = [[
      normalized.userEmail,
      normalized.videoTitle,
      normalized.videoId,
      normalized.watchedRanges,
      normalized.watchedSecondsCount,
      normalized.lastPlaybackPosition,
      normalized.updatedAt,
      normalized.sourceVersion
    ]];

    if (existing) {
      progressSheet.getRange(existing.rowNumber, 1, 1, rowValues[0].length).setValues(rowValues);
    } else {
      progressSheet.appendRow(rowValues[0]);
    }
    SpreadsheetApp.flush();

    return {
      success: true,
      skipped: false,
      progress: {
        userEmail: normalized.userEmail,
        videoTitle: normalized.videoTitle,
        videoId: normalized.videoId,
        watchedRanges: normalized.watchedRanges,
        watchedSecondsCount: normalized.watchedSecondsCount,
        lastPlaybackPosition: normalized.lastPlaybackPosition,
        updatedAt: normalized.updatedAt,
        sourceVersion: normalized.sourceVersion
      }
    };
  } catch (error) {
    console.error('同步觀看進度失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '無法同步觀看進度。'
    };
  }
}

// 舊前端相容入口，保留摘要寫入能力。
function submitTrainingResult(data) {
  return runLegacyCourseWrite_(() => storeLegacyTrainingResult_(data));
}

function storeLegacyTrainingResult_(data) {
  try {
    ensureSheetHeaders_();
    let email = String((data && data.userName) || '').trim();
    const score = Number((data && data.score) || 0);
    const isPassed = Boolean(data && data.isPassed);

    if (data && data.authContext && data.authContext.isShadowAuth) {
      try {
        const authUser = resolveAuthenticatedUser_(data, data.videoTitle);
        if (authUser && authUser.email) {
          email = authUser.email;
        }
      } catch (e) {
        console.warn('submitTrainingResult 解析 authContext 失敗:', e);
      }
    }

    writeTrainingRecord_({
      timestamp: new Date(),
      attemptId: Utilities.getUuid(),
      userName: getUserNameByEmail(email),
      userEmail: email,
      videoTitle: data && data.videoTitle ? data.videoTitle : '',
      score,
      isPassed
    });

    return { success: true, message: '紀錄已成功儲存！' };
  } catch (error) {
    console.error('寫入試算表失敗:', error);
    return { success: false, message: '系統發生錯誤，無法儲存紀錄。' };
  }
}

function ensureSheetHeaders_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SHEET_HEADERS).forEach((sheetName) => {
    let sheet = ss.getSheetByName(sheetName);
    const headers = SHEET_HEADERS[sheetName];

    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
    }

    const headerRange = sheet.getRange(1, 1, 1, headers.length);
    const currentHeaders = headerRange.getDisplayValues()[0];
    const shouldRewriteHeader = headers.some((header, index) => currentHeaders[index] !== header);

    if (shouldRewriteHeader) {
      headerRange.setValues([headers]);
      headerRange.setFontWeight('bold').setBackground('#f8fafc');
    }
  });
}

function normalizeProgressPayload_(payload, options) {
  const normalized = {
    userEmail: String(payload && payload.userEmail || '').trim(),
    videoTitle: String(payload && payload.videoTitle || '').trim(),
    videoId: String(payload && payload.videoId || '').trim(),
    watchedRanges: String(payload && payload.watchedRanges || '').trim(),
    watchedSecondsCount: Number(payload && payload.watchedSecondsCount || 0),
    lastPlaybackPosition: Number(payload && payload.lastPlaybackPosition || 0),
    updatedAt: normalizeIsoTimestamp_(payload && payload.updatedAt),
    sourceVersion: String(payload && payload.sourceVersion || '2').trim()
  };

  if (!normalized.userEmail) {
    throw new Error('缺少使用者信箱。');
  }
  if (!normalized.videoId) {
    throw new Error('缺少影片ID。');
  }
  if (options && options.requireProgressData) {
    if (!normalized.updatedAt) {
      throw new Error('缺少觀看進度更新時間。');
    }
    if (normalized.watchedSecondsCount < 0) {
      throw new Error('觀看秒數不可為負值。');
    }
  }

  return normalized;
}

function normalizeIsoTimestamp_(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('觀看進度時間格式錯誤。');
  }
  return parsed.toISOString();
}

function compareIsoTimestamps_(left, right) {
  const leftTime = Date.parse(String(left || ''));
  const rightTime = Date.parse(String(right || ''));
  const normalizedLeft = Number.isNaN(leftTime) ? 0 : leftTime;
  const normalizedRight = Number.isNaN(rightTime) ? 0 : rightTime;
  if (normalizedLeft === normalizedRight) return 0;
  return normalizedLeft > normalizedRight ? 1 : -1;
}

function findProgressRow_(sheet, userEmail, videoId) {
  if (!sheet) return null;

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  const values = sheet.getRange(1, 1, lastRow, SHEET_HEADERS[QUIZ_CONFIG.progressSheetName].length).getDisplayValues();
  for (let i = 1; i < values.length; i += 1) {
    const row = values[i];
    if (String(row[0] || '').trim() === userEmail && String(row[2] || '').trim() === videoId) {
      return {
        rowNumber: i + 1,
        userEmail: String(row[0] || '').trim(),
        videoTitle: String(row[1] || '').trim(),
        videoId: String(row[2] || '').trim(),
        watchedRanges: String(row[3] || '').trim(),
        watchedSecondsCount: Number(row[4] || 0),
        lastPlaybackPosition: Number(row[5] || 0),
        updatedAt: String(row[6] || '').trim(),
        sourceVersion: String(row[7] || '').trim()
      };
    }
  }

  return null;
}

function loadQuestionBank_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(QUIZ_CONFIG.questionSheetName);
  const headers = SHEET_HEADERS[QUIZ_CONFIG.questionSheetName];

  if (!sheet) {
    throw new Error('找不到「題庫」工作表。');
  }

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    throw new Error('題庫尚未建立內容，請先在「題庫」工作表新增題目。');
  }

  const lastColumn = Math.max(sheet.getLastColumn(), headers.length);
  const values = sheet.getRange(1, 1, lastRow, lastColumn).getDisplayValues();
  const headerIndex = buildHeaderIndex_(values[0], headers);
  const questions = [];

  for (let i = 1; i < values.length; i += 1) {
    const row = values[i];
    const questionId = getCell_(row, headerIndex, '題目ID') || `ROW-${i + 1}`;
    const enabledValue = getCell_(row, headerIndex, '是否啟用');
    const type = normalizeQuestionType_(getCell_(row, headerIndex, '題型'));
    const prompt = getCell_(row, headerIndex, '題目內容');
    const answerCodes = normalizeAnswerCodes_(getCell_(row, headerIndex, '正確答案'));
    const options = ['A', 'B', 'C', 'D', 'E']
      .map((code) => ({
        code,
        text: getCell_(row, headerIndex, `選項${code}`)
      }))
      .filter((option) => option.text);

    if (!isEnabledQuestion_(enabledValue)) continue;
    if (!prompt) continue;
    if (!type) continue;
    if (options.length < 2) continue;
    if (answerCodes.length === 0) continue;
    if ((type === '是非' || type === '單選') && answerCodes.length !== 1) continue;

    questions.push({
      questionId,
      year: getCell_(row, headerIndex, '年度'),
      topic: getCell_(row, headerIndex, '主題') || '未分類',
      type,
      prompt,
      options,
      answerCodes,
      explanation: getCell_(row, headerIndex, '答案說明'),
      source: getCell_(row, headerIndex, '來源標註'),
      note: getCell_(row, headerIndex, '備註')
    });
  }

  if (questions.length < QUIZ_CONFIG.questionCount) {
    throw new Error(`題庫啟用題數不足 ${QUIZ_CONFIG.questionCount} 題，請先補齊或啟用更多題目。`);
  }

  return questions;
}

function selectQuestions_(questionBank, count) {
  const shuffled = shuffleArray_(questionBank.slice());
  const bucketMap = Object.create(null);

  shuffled.forEach((question) => {
    const key = question.topic || '未分類';
    if (!bucketMap[key]) {
      bucketMap[key] = [];
    }
    bucketMap[key].push(question);
  });

  const selected = [];
  const topicKeys = shuffleArray_(Object.keys(bucketMap));

  topicKeys.forEach((topic) => {
    if (selected.length >= count) return;
    const candidates = bucketMap[topic];
    if (candidates.length > 0) {
      selected.push(candidates.pop());
    }
  });

  const remainingPool = shuffleArray_(
    Object.keys(bucketMap).reduce((list, topic) => list.concat(bucketMap[topic]), [])
  );

  while (selected.length < count && remainingPool.length > 0) {
    selected.push(remainingPool.pop());
  }

  return shuffleArray_(selected).map((question, index) => ({
    order: index + 1,
    ...question
  }));
}

function toQuestionPayload_(question) {
  return {
    questionId: question.questionId,
    order: question.order,
    topic: question.topic,
    type: question.type,
    prompt: question.prompt,
    options: question.options
  };
}

function validateQuizPayload_(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('測驗資料格式錯誤。');
  }
  if (!payload.attemptId) {
    throw new Error('找不到測驗批次，請重新載入題目後再送出。');
  }
  if (!payload.userEmail) {
    throw new Error('無法辨識使用者信箱，請重新整理頁面後再試。');
  }
  if (!Array.isArray(payload.answers)) {
    throw new Error('缺少作答內容，請重新作答後再送出。');
  }
}

function getAttemptQuestions_(attemptId) {
  const cache = CacheService.getScriptCache();
  const cached = cache.get(getAttemptCacheKey_(attemptId));
  if (!cached) {
    throw new Error('本次測驗題目已失效，請重新開始測驗。');
  }

  const parsed = JSON.parse(cached);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('本次測驗題目資料異常，請重新開始測驗。');
  }
  return parsed;
}

function normalizeAnswers_(answers) {
  const answerMap = {};
  answers.forEach((item) => {
    if (!item || !item.questionId) return;
    answerMap[item.questionId] = normalizeAnswerCodes_(item.selectedAnswers);
  });
  return answerMap;
}

function gradeAnswers_(questions, answerMap) {
  let score = 0;
  const gradedQuestions = questions.map((question) => {
    const selectedAnswers = answerMap[question.questionId] || [];
    const normalizedCorrect = normalizeAnswerCodes_(question.answerCodes);
    const isCorrect = arraysEqual_(selectedAnswers, normalizedCorrect);
    const questionScore = isCorrect ? QUIZ_CONFIG.pointsPerQuestion : 0;

    score += questionScore;

    return {
      ...question,
      selectedAnswers,
      isCorrect,
      questionScore
    };
  });

  return {
    score,
    isPassed: score >= QUIZ_CONFIG.passingScore,
    gradedQuestions
  };
}

function writeTrainingRecord_(record) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(QUIZ_CONFIG.trainingRecordSheetName);
  const resultStatus = record.isPassed ? '通過' : '未通過';

  sheet.appendRow([
    record.timestamp,
    record.userName,
    record.userEmail,
    record.videoTitle,
    record.score,
    resultStatus,
    record.attemptId,
    QUIZ_CONFIG.questionCount,
    QUIZ_CONFIG.passingScore
  ]);
  SpreadsheetApp.flush();
}

function writeAnswerRecords_(record) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(QUIZ_CONFIG.answerRecordSheetName);
  const rows = record.gradedQuestions.map((question) => [
    record.timestamp,
    record.attemptId,
    record.userName,
    record.userEmail,
    record.videoTitle,
    question.order,
    question.questionId,
    question.topic,
    question.type,
    question.prompt,
    question.options.map((option) => `${option.code}:${option.text}`).join(' | '),
    normalizeAnswerCodes_(question.answerCodes).join(','),
    normalizeAnswerCodes_(question.selectedAnswers).join(','),
    question.isCorrect ? '是' : '否',
    question.questionScore,
    question.source
  ]);

  if (rows.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
    SpreadsheetApp.flush();
  }
}

function buildHeaderIndex_(actualHeaders, requiredHeaders) {
  const headerIndex = {};
  requiredHeaders.forEach((header) => {
    const index = actualHeaders.indexOf(header);
    if (index === -1) {
      throw new Error(`題庫欄位缺少「${header}」，請先補齊工作表標題列。`);
    }
    headerIndex[header] = index;
  });
  return headerIndex;
}

function getCell_(row, headerIndex, headerName) {
  return String(row[headerIndex[headerName]] || '').trim();
}

function isEnabledQuestion_(value) {
  const normalized = String(value || '').trim().toUpperCase();
  return ['Y', 'YES', 'TRUE', '1', '是'].includes(normalized);
}

function normalizeQuestionType_(value) {
  const normalized = String(value || '').trim();
  if (normalized === '是非' || normalized === '是非題') return '是非';
  if (normalized === '單選' || normalized === '單選題') return '單選';
  if (normalized === '複選' || normalized === '複選題') return '複選';
  return '';
}

function normalizeAnswerCodes_(value) {
  let rawValues = value;
  if (Array.isArray(value)) {
    rawValues = value.join(',');
  }

  return String(rawValues || '')
    .split(/[,、\s]+/)
    .map((item) => item.replace(/[^A-E]/gi, '').toUpperCase())
    .filter((item) => item)
    .filter((item, index, list) => list.indexOf(item) === index)
    .sort();
}

function arraysEqual_(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function shuffleArray_(array) {
  for (let i = array.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function getAttemptCacheKey_(attemptId) {
  return `quiz_attempt_${attemptId}`;
}

/**
 * 簡易統計頁面：在勤狀態白名單判斷
 */
const SIMPLE_STATS_ELIGIBLE_STATUSES = new Set(['在勤', '育嬰假']);

function isEligiblePersonnelStatus_(status) {
  return SIMPLE_STATS_ELIGIBLE_STATUSES.has(String(status || '').trim());
}

/**
 * 簡易統計頁面：工作地點排除判斷 (排除 outside)
 */
function isExcludedLocation_(location) {
  return String(location || '').trim().toLowerCase() === 'outside';
}

/**
 * 簡易統計頁面：學員測驗狀態判定
 */
function resolveSimpleLearnerTrainingStatus_(hasPassed, attemptCount) {
  if (hasPassed) return 'passed';
  if (attemptCount > 0) return 'failed';
  return 'unattempted';
}

function getSimpleLearnerStatusLabel_(status) {
  const labels = {
    passed: '通過',
    failed: '未通過',
    unattempted: '未受訓'
  };
  return labels[status] || '未受訓';
}

/**
 * 從人員主檔與訓練紀錄陣列計算簡易統計資料（不包含任何分數欄位）
 */
function buildSimpleTrainingStatsFromData_(personnelRows, trainingRows, courseTitle = '') {
  const quizByEmail = new Map();
  let defaultCourseTitle = courseTitle;

  if (Array.isArray(trainingRows) && trainingRows.length > 1) {
    for (let i = 1; i < trainingRows.length; i += 1) {
      const email = normalizeEmail_(trainingRows[i][2]);
      if (!email) continue;
      const courseTitle = String(trainingRows[i][3] || '').trim();
      const result = String(trainingRows[i][5] || '').trim();
      if (courseTitle && !defaultCourseTitle) defaultCourseTitle = courseTitle;

      if (!quizByEmail.has(email)) {
        quizByEmail.set(email, {
          hasPassed: false,
          attemptCount: 0
        });
      }
      const record = quizByEmail.get(email);
      record.attemptCount += 1;
      if (result === '通過') {
        record.hasPassed = true;
      }
    }
  }

  const learners = [];
  let totalEligible = 0;
  let passedCount = 0;
  let failedCount = 0;
  let unattemptedCount = 0;

  if (Array.isArray(personnelRows) && personnelRows.length > 1) {
    for (let i = 1; i < personnelRows.length; i += 1) {
      const email = normalizeEmail_(personnelRows[i][0]);
      if (!email) continue;
      const name = String(personnelRows[i][1] || '').trim();
      const status = String(personnelRows[i][2] || '').trim();
      const location = String(personnelRows[i][7] || '').trim();

      // 篩選：C 欄為在勤/育嬰假 且 H 欄非 outside
      if (!isEligiblePersonnelStatus_(status)) continue;
      if (isExcludedLocation_(location)) continue;

      totalEligible += 1;
      const quiz = quizByEmail.get(email) || { hasPassed: false, attemptCount: 0 };
      const trainingStatus = resolveSimpleLearnerTrainingStatus_(quiz.hasPassed, quiz.attemptCount);
      const trainingStatusLabel = getSimpleLearnerStatusLabel_(trainingStatus);

      if (trainingStatus === 'passed') {
        passedCount += 1;
      } else if (trainingStatus === 'failed') {
        failedCount += 1;
      } else {
        unattemptedCount += 1;
      }

      learners.push({
        name,
        email,
        status,
        location,
        trainingStatus,
        trainingStatusLabel
      });
    }
  }

  // 排序：未完成優先 (failed -> unattempted -> passed)，同狀態依姓名排序
  const statusSortWeight = { failed: 1, unattempted: 2, passed: 3 };
  learners.sort((a, b) => {
    const weightA = statusSortWeight[a.trainingStatus] || 99;
    const weightB = statusSortWeight[b.trainingStatus] || 99;
    if (weightA !== weightB) return weightA - weightB;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hant');
  });

  const incompleteCount = failedCount + unattemptedCount;
  const completionPercent = totalEligible > 0
    ? Math.round((passedCount / totalEligible) * 1000) / 10
    : 0;
  const completionRate = `${completionPercent.toFixed(1)}%`;

  return {
    success: true,
    generatedAt: typeof Utilities !== 'undefined' && Utilities.formatDate
      ? Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm:ss')
      : new Date().toISOString(),
    courseTitle: defaultCourseTitle || '資安暨個資教育訓練',
    summary: {
      totalEligible,
      passedCount,
      failedCount,
      unattemptedCount,
      incompleteCount,
      completionRate,
      completionPercent
    },
    learners
  };
}

/**
 * 前端 API：獲取簡易教育訓練即時統計數據
 */
function getSimpleTrainingStats() {
  try {
    const masterSS = getMasterSpreadsheet_();
    const personnelSheet = getRequiredSheet_(masterSS, '人員主檔');
    const personnelRows = personnelSheet.getDataRange().getDisplayValues();

    const activeSS = SpreadsheetApp.getActiveSpreadsheet();
    const migrated = getMigratedLegacyCourse_(activeSS);
    if (migrated) {
      const { title } = migrated.metadata;
      const trainingRows = [SHEET_HEADERS.訓練紀錄];
      readCourseLearningStates_(activeSS, migrated).forEach(({ attempts }, email) => {
        attempts.forEach(({ passed }) =>
          trainingRows.push(['', '', email, title, '', passed ? '通過' : '未通過']));
      });
      return buildSimpleTrainingStatsFromData_(personnelRows, trainingRows, title);
    }
    let trainingRows = [];
    let trainingSheet = activeSS ? activeSS.getSheetByName(QUIZ_CONFIG.trainingRecordSheetName) : null;
    if (!trainingSheet && masterSS) {
      trainingSheet = masterSS.getSheetByName(QUIZ_CONFIG.trainingRecordSheetName);
    }
    if (trainingSheet && trainingSheet.getLastRow() >= 1) {
      trainingRows = trainingSheet.getDataRange().getDisplayValues();
    }

    return buildSimpleTrainingStatsFromData_(personnelRows, trainingRows);
  } catch (error) {
    console.error('獲取簡易教育訓練統計失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : '無法載入統計數據',
      summary: {
        totalEligible: 0,
        passedCount: 0,
        failedCount: 0,
        unattemptedCount: 0,
        incompleteCount: 0,
        completionRate: '0.0%',
        completionPercent: 0
      },
      learners: []
    };
  }
}

/**
 * =========================================================
 * 未完成通知台模組 (Mention Notification Module)
 * =========================================================
 */

const MENTION_CONFIG = {
  allowedEmailsPropertyKey: 'DASHBOARD_ALLOWED_EMAILS',
  requiredWatchSeconds: 3600,
  passingScore: 70,
  defaultCourseTitle: '資訊安全暨個資保護教育訓練',
  personnelSheetName: '人員主檔',
  orgSheetName: '組織架構樹',
  assignmentSheetName: '人員職務配置',
  progressSheetName: '觀看進度',
  quizRecordSheetName: '訓練紀錄',
  notificationLogSheetName: '通知紀錄',
  trainingImportRecipientPropertyKey: 'TRAINING_IMPORT_RECIPIENT_EMAIL',
  trainingImportTemplatePropertyKey: 'TRAINING_IMPORT_TEMPLATE_FILE_ID',
  trainingImportLogSheetName: '訓練匯出紀錄',
  trainingImportMaxRows: 999,
  trainingImportMaxAttachmentBytes: 20 * 1024 * 1024
};

/**
 * 取得允許存取通知台之 Email 白名單
 * 讀取 Script Properties 中的 DASHBOARD_ALLOWED_EMAILS
 * @returns {string[]}
 */
function getDashboardAllowedEmails_() {
  let raw = '';
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
      const props = PropertiesService.getScriptProperties();
      if (props && props.getProperty) {
        const key = (typeof MENTION_CONFIG !== 'undefined' && MENTION_CONFIG.allowedEmailsPropertyKey) || 'DASHBOARD_ALLOWED_EMAILS';
        raw = props.getProperty(key) || '';
      }
    }
  } catch (e) {}

  return String(raw || '')
    .split(/[\n,;]+/)
    .map((item) => normalizeEmail_(item))
    .filter(Boolean);
}

/**
 * 檢查使用者是否具備存取通知台之權限 (白名單制 + Default-Deny)
 * @param {string} viewerEmail - 使用者 Email
 * @returns {boolean}
 */
function canAccessMention_(viewerEmail) {
  const email = normalizeEmail_(viewerEmail);
  const allowed = getDashboardAllowedEmails_();
  if (allowed.length > 0) {
    if (!email) return false;
    return allowed.includes(email);
  }
  // 若白名單未設定：若處於 Node.js 測試環境且未設定白名單則寬容（相容純邏輯單元測試），真實 GAS 環境則一律 Default-Deny
  if (typeof process !== 'undefined' && process.env) {
    return true;
  }
  return false;
}

/**
 * 取得允許存取課程管理之 Email 白名單
 * 讀取 Script Properties 中的 COURSE_ADMIN_EMAILS
 * @returns {string[]}
 */
function getCourseAdminEmails_() {
  let raw = '';
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
      const props = PropertiesService.getScriptProperties();
      if (props && props.getProperty) {
        raw = props.getProperty('COURSE_ADMIN_EMAILS') || '';
      }
    }
  } catch (e) {}

  return String(raw || '')
    .split(/[,;\s]+/)
    .map((item) => normalizeEmail_(item))
    .filter(Boolean);
}

/**
 * 檢查使用者是否具備存取課程管理之權限 (白名單制 + 嚴格 Default-Deny)
 * @param {string} viewerEmail - 使用者 Email
 * @returns {boolean}
 */
function canAccessCourseAdmin_(viewerEmail) {
  const email = normalizeEmail_(viewerEmail);
  if (!email) return false;
  return getCourseAdminEmails_().includes(email);
}

/**
 * 正規化管理員導覽列使用的 Web App 基礎網址，拒絕沙盒網域與非 http(s) 協定
 * @param {string} rawUrl - 原始網址
 * @returns {string} 乾淨的基礎網址，或空字串
 */
function normalizeAdminNavBaseUrl_(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value || value === '#' || value.toLowerCase().includes('googleusercontent.com')) {
    return '';
  }
  if (!/^https?:\/\/[^/\s?#]+/i.test(value)) {
    return '';
  }
  return value.split('?')[0].split('#')[0];
}

/**
 * 依據授權狀態與基礎網址建構管理員快速切換 FAB 設定（純函式）
 * @param {string} viewerEmail - 伺服端真實登入者 Email
 * @param {string} baseUrl - 伺服端 Web App 基礎網址
 * @returns {{canAccessAdminNav: boolean, webAppUrl: string, items: Array<Object>}}
 */
function buildAdminNavigationConfig_(viewerEmail, baseUrl) {
  const normalizedEmail = normalizeEmail_(viewerEmail);
  if (!normalizedEmail) {
    return { canAccessAdminNav: false, webAppUrl: '', items: [] };
  }
  const hasMentionAccess = canAccessMention_(normalizedEmail);
  const hasCourseAdminAccess = canAccessCourseAdmin_(normalizedEmail);
  if (!hasMentionAccess && !hasCourseAdminAccess) {
    return { canAccessAdminNav: false, webAppUrl: '', items: [] };
  }
  const cleanBaseUrl = normalizeAdminNavBaseUrl_(baseUrl);
  if (!cleanBaseUrl) {
    return { canAccessAdminNav: false, webAppUrl: '', items: [] };
  }

  const items = [
    {
      id: 'index',
      page: 'index',
      label: '教育訓練首頁',
      description: '學員課程影片與測驗首頁',
      url: cleanBaseUrl
    }
  ];
  if (hasMentionAccess) {
    items.push(
      {
        id: 'stats',
        page: 'stats',
        label: '即時統計',
        description: '簡易課程統計儀表板',
        url: cleanBaseUrl + '?page=stats'
      },
      {
        id: 'mention',
        page: 'mention',
        label: '通知台',
        description: '未完成通知與報表匯出',
        url: cleanBaseUrl + '?page=mention'
      }
    );
  }
  if (hasCourseAdminAccess) {
    items.push({
      id: 'course-admin',
      page: 'course-admin',
      label: '課程管理',
      description: '課程草稿、題庫與發布設定',
      url: cleanBaseUrl + '?page=course-admin'
    });
  }

  return {
    canAccessAdminNav: true,
    webAppUrl: cleanBaseUrl,
    items: items
  };
}

/**
 * 取得管理員快速切換 FAB 導覽設定（Default-Deny）。
 * 一律以伺服端真實 Google Session 身分透過 DASHBOARD_ALLOWED_EMAILS 與 COURSE_ADMIN_EMAILS 驗證，
 * 不信任前端參數，避免 USER_DEPLOYING 模式或影子免登入連結越權顯示管理入口。
 *
 * @returns {{canAccessAdminNav: boolean, webAppUrl: string, items: Array<Object>}}
 */
function getAdminNavigationConfig() {
  try {
    const viewerEmail = getCurrentUserEmail();
    const baseUrl = resolveBaseCourseUrl_('');
    return buildAdminNavigationConfig_(viewerEmail, baseUrl);
  } catch (error) {
    console.error('取得管理員導覽設定失敗:', error);
    return { canAccessAdminNav: false, webAppUrl: '', items: [] };
  }
}

/**
 * 產製通知台權限不足之 HTML 頁面
 * @param {string} viewerEmail - 使用者 Email
 * @returns {string} HTML 內容
 */
function buildMentionAccessDeniedHtml_(viewerEmail) {
  const safeEmail = escapeHtml_(viewerEmail || '未登入帳號');
  const propertyKey = escapeHtml_((typeof MENTION_CONFIG !== 'undefined' && MENTION_CONFIG.allowedEmailsPropertyKey) || 'DASHBOARD_ALLOWED_EMAILS');
  return '<!DOCTYPE html>\n' +
    '<html lang="zh-TW">\n' +
    '<head>\n' +
    '  <meta charset="UTF-8">\n' +
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n' +
    '  <title>權限不足 - 資安教育訓練未完成通知台</title>\n' +
    '  <style>\n' +
    '    :root {\n' +
    '      --bg: #f8fafc;\n' +
    '      --card: #ffffff;\n' +
    '      --text: #0f172a;\n' +
    '      --muted: #64748b;\n' +
    '      --line: #e2e8f0;\n' +
    '      --warn: #dc2626;\n' +
    '    }\n' +
    '    * { box-sizing: border-box; }\n' +
    '    body {\n' +
    '      margin: 0;\n' +
    '      min-height: 100vh;\n' +
    '      display: grid;\n' +
    '      place-items: center;\n' +
    '      padding: 24px;\n' +
    '      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans TC", sans-serif;\n' +
    '      background: radial-gradient(circle at top left, rgba(79, 70, 229, 0.08), transparent 28%), linear-gradient(180deg, #f8fafc 0%, #edf2f7 100%);\n' +
    '      color: var(--text);\n' +
    '    }\n' +
    '    .panel {\n' +
    '      width: min(540px, 100%);\n' +
    '      padding: 36px 32px;\n' +
    '      border-radius: 20px;\n' +
    '      background: var(--card);\n' +
    '      border: 1px solid var(--line);\n' +
    '      box-shadow: 0 20px 40px -15px rgba(15, 23, 42, 0.08);\n' +
    '      text-align: left;\n' +
    '    }\n' +
    '    .eyebrow {\n' +
    '      display: inline-flex;\n' +
    '      align-items: center;\n' +
    '      padding: 6px 12px;\n' +
    '      border-radius: 999px;\n' +
    '      background: #fee2e2;\n' +
    '      color: var(--warn);\n' +
    '      font-size: 12px;\n' +
    '      font-weight: 700;\n' +
    '      letter-spacing: 0.05em;\n' +
    '    }\n' +
    '    h1 {\n' +
    '      margin: 20px 0 12px;\n' +
    '      font-size: 22px;\n' +
    '      font-weight: 700;\n' +
    '      line-height: 1.3;\n' +
    '      color: #1e293b;\n' +
    '    }\n' +
    '    p {\n' +
    '      margin: 0 0 16px;\n' +
    '      color: var(--muted);\n' +
    '      font-size: 14px;\n' +
    '      line-height: 1.7;\n' +
    '    }\n' +
    '    code {\n' +
    '      display: inline-block;\n' +
    '      padding: 2px 8px;\n' +
    '      border-radius: 6px;\n' +
    '      background: #f1f5f9;\n' +
    '      color: #4338ca;\n' +
    '      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;\n' +
    '      font-size: 13px;\n' +
    '      font-weight: 600;\n' +
    '    }\n' +
    '    .footer {\n' +
    '      margin-top: 24px;\n' +
    '      padding-top: 20px;\n' +
    '      border-top: 1px solid var(--line);\n' +
    '      font-size: 13px;\n' +
    '      color: #94a3b8;\n' +
    '    }\n' +
    '  </style>\n' +
    '</head>\n' +
    '<body>\n' +
    '  <main class="panel">\n' +
    '    <div class="eyebrow">ACCESS RESTRICTED</div>\n' +
    '    <h1>您目前沒有使用通知台的權限</h1>\n' +
    '    <p>目前登入帳號：<code>' + safeEmail + '</code></p>\n' +
    '    <p>此頁面僅限系統管理員與指定負責人操作。若需存取權限，請確認 Apps Script「指令碼屬性（Script Properties）」中已將您的信箱加入 <code>' + propertyKey + '</code> 設定值。</p>\n' +
    '    <div class="footer">\n' +
    '      如有任何權限疑問，請聯絡專案規劃組(策略組)或資安承辦人員。\n' +
    '    </div>\n' +
    '  </main>\n' +
    '</body>\n' +
    '</html>';
}

function isOutsideLocation_(location) {
  return String(location || '').trim().toLowerCase() === 'outside';
}

function isValidEmail_(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function escapeHtml_(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function isEthicsCommitteeMember_(learner, context) {
  if (!learner) return false;
  const status = String(learner.personnelStatus || '').trim();
  if (status === '倫理委員會' || status.includes('倫理委員會')) return true;

  const orgCode = String(learner.assignmentOrgCode || '').trim().toUpperCase();
  if (orgCode === 'EGC') return true;

  const orgName = String(learner.assignmentOrgName || '').trim();
  if (orgName.includes('倫理委員會')) return true;

  const title = String(learner.assignmentTitle || '').trim();
  if (title.includes('倫理委員')) return true;

  if (Array.isArray(learner.assignments)) {
    for (let i = 0; i < learner.assignments.length; i += 1) {
      const asgn = learner.assignments[i];
      const aCode = String(asgn.orgCode || '').trim().toUpperCase();
      const aName = String(asgn.orgName || asgn.name || '').trim();
      const aTitle = String(asgn.title || '').trim();
      if (aCode === 'EGC' || aName.includes('倫理委員會') || aTitle.includes('倫理委員')) {
        return true;
      }
    }
  }

  if (context && Array.isArray(context.assignments)) {
    const normEmail = normalizeEmail_(learner.email);
    for (let i = 0; i < context.assignments.length; i += 1) {
      const asgn = context.assignments[i];
      if (normalizeEmail_(asgn.email) === normEmail) {
        const aCode = String(asgn.orgCode || '').trim().toUpperCase();
        const aName = String(asgn.orgName || asgn.name || '').trim();
        const aTitle = String(asgn.title || '').trim();
        if (aCode === 'EGC' || aName.includes('倫理委員會') || aTitle.includes('倫理委員')) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * 判定是否為委外廠商或合作廠商人員/駐站
 */
function isVendorPersonnel_(learner, context) {
  if (!learner) return false;

  const isVendorString = (str) => {
    const s = String(str || '').trim();
    if (!s) return false;
    return (
      s === '委外' ||
      s === '委外廠商' ||
      s === '合作' ||
      s === '合作廠商' ||
      s.includes('委外') ||
      s.includes('廠商')
    );
  };

  const isVendorOrgCode = (code) => {
    const c = normalizeOrgCode_(code);
    return c.startsWith('GRP-CO-EX-') || c.includes('EX-');
  };

  // 1. 檢查人員在勤狀態 (人員主檔 C 欄)
  if (isVendorString(learner.personnelStatus)) return true;

  // 2. 檢查工作地點 (人員主檔 H 欄)
  if (isVendorString(learner.location)) return true;

  // 3. 檢查主職組別代碼 (GRP-CO-EX-* 為委外駐站)
  if (isVendorOrgCode(learner.assignmentOrgCode)) return true;

  // 4. 檢查主職組別名稱與職稱
  if (isVendorString(learner.assignmentOrgName) || isVendorString(learner.assignmentTitle)) return true;

  // 5. 檢查 learner 本身的 assignments
  if (Array.isArray(learner.assignments)) {
    for (let i = 0; i < learner.assignments.length; i += 1) {
      const asgn = learner.assignments[i];
      if (isVendorOrgCode(asgn.orgCode)) return true;
      if (isVendorString(asgn.orgName || asgn.name) || isVendorString(asgn.title)) return true;
    }
  }

  // 6. 檢查 context.assignments (全域職務配置)
  if (context && Array.isArray(context.assignments)) {
    const normEmail = normalizeEmail_(learner.email);
    for (let i = 0; i < context.assignments.length; i += 1) {
      const asgn = context.assignments[i];
      if (normalizeEmail_(asgn.email) === normEmail) {
        if (isVendorOrgCode(asgn.orgCode)) return true;
        if (isVendorString(asgn.orgName || asgn.name) || isVendorString(asgn.title)) return true;
      }
    }
  }

  return false;
}

/**
 * 判定是否為生醫轉譯研究中心或轉譯中心編制人員
 * @param {Object} learner - 學員物件
 * @param {Object} [context] - 上下文物件
 * @returns {boolean}
 */
function isTranslationCenterPersonnel_(learner, context) {
  if (!learner) return false;
  const isTransl = (str) => {
    const s = String(str || '').trim();
    if (!s) return false;
    return (
      s === '轉譯中心' ||
      s === '生醫轉譯研究中心' ||
      s.includes('轉譯中心') ||
      s.includes('生醫轉譯')
    );
  };

  // 1. 檢查人員主檔 C 欄狀態
  if (isTransl(learner.personnelStatus)) return true;

  // 2. 檢查工作地點 (H 欄)
  if (isTransl(learner.location)) return true;

  // 3. 檢查主職組別名稱與職稱
  if (isTransl(learner.assignmentOrgName) || isTransl(learner.assignmentTitle)) return true;

  // 4. 檢查 learner 本身的 assignments
  if (Array.isArray(learner.assignments)) {
    for (let i = 0; i < learner.assignments.length; i += 1) {
      const asgn = learner.assignments[i];
      if (isTransl(asgn.orgName || asgn.name) || isTransl(asgn.title)) return true;
    }
  }

  // 5. 檢查 context.assignments (全域職務配置)
  if (context && Array.isArray(context.assignments)) {
    const normEmail = normalizeEmail_(learner.email);
    for (let i = 0; i < context.assignments.length; i += 1) {
      const asgn = context.assignments[i];
      if (normalizeEmail_(asgn.email) === normEmail) {
        if (isTransl(asgn.orgName || asgn.name) || isTransl(asgn.title)) return true;
      }
    }
  }

  return false;
}

function formatChineseDeadlineDate_(dateStr) {
  const safeStr = String(dateStr || '').trim();
  if (!safeStr) return '8 月 30 日';
  const m = safeStr.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) {
    const y = m[1];
    const mon = parseInt(m[2], 10);
    const d = parseInt(m[3], 10);
    return `${y} 年 ${mon} 月 ${d} 日`;
  }
  return safeStr;
}

function buildNotificationWatchReminderHtml_() {
  return [
    '<p>※ 觀看提醒：<br>',
    '1. 觀看時請勿快轉或頻繁切換視窗，系統將定期確認在座狀態。<br>',
    '2. 需完整觀看達規定時數，課後評量始算有效。</p>'
  ].join('');
}

function buildNotificationLoginReminderHtml_() {
  return [
    '<p>※ 登入提醒：<br>',
    '請先確認瀏覽器在公務 Google 帳號登入狀態，再點擊下面的“前往上課”，學習紀錄將自動為您保存與同步。</p>'
  ].join('');
}

function buildNotificationShadowLoginReminderHtml_() {
  return [
    '<p>※ 專屬免登入提醒：<br>',
    '請點擊下方“前往上課”，此專屬連結已內嵌安全認證憑證，點擊進入後系統將<strong>自動認列您的公務身分</strong>，無需切換或登入 公務的 Google 帳號，學習與測驗紀錄將自動為您保存與同步。</p>'
  ].join('');
}

function buildNotificationAutoReplyFooterHtml_() {
  return [
    '<p style="color: #64748b; font-size: 0.9em; margin-top: 24px;">',
    '此為自動發送之通知信件，無需直接回覆。<br>',
    '如有任何問題，請聯絡專案規劃組(策略組)。',
    '</p>'
  ].join('');
}

/**
 * 產生預設寄件者顯示名稱 (Sender Name)
 * 預設格式：臺灣人體生物資料庫資安暨個資教育訓練(專案規劃組/策略組-操作者姓名)
 * 若查無操作者姓名則以「ＸＸＸ」替代
 * @param {string} viewerEmail - 操作者公務信箱
 * @param {Object} [context] - 上下文 (可選，優先從中查詢姓名減少試算表讀取)
 * @returns {string} 寄件者顯示名稱
 */
function resolveDefaultMentionSenderName_(viewerEmail, context) {
  let operatorName = 'ＸＸＸ';
  try {
    const norm = normalizeEmail_(viewerEmail);
    if (context && norm) {
      if (Array.isArray(context.learners)) {
        const found = context.learners.find((l) => normalizeEmail_(l.email) === norm);
        if (found && found.name && String(found.name).trim()) {
          operatorName = String(found.name).trim();
        }
      }
      if (operatorName === 'ＸＸＸ' && Array.isArray(context.assignments)) {
        const foundA = context.assignments.find((a) => normalizeEmail_(a.email) === norm);
        if (foundA && foundA.name && String(foundA.name).trim()) {
          operatorName = String(foundA.name).trim();
        }
      }
    }
    if (operatorName === 'ＸＸＸ' && typeof getUserNameByEmail === 'function' && typeof ENV !== 'undefined' && ENV && ENV.MASTER_SHEET_ID) {
      const name = getUserNameByEmail(viewerEmail);
      if (name && String(name).trim()) {
        operatorName = String(name).trim();
      }
    }
  } catch (e) {
    // 降級使用預設 ＸＸＸ
  }
  return `臺灣人體生物資料庫資安暨個資教育訓練(專案規劃組/策略組-${operatorName})`;
}

function hasExecutiveAdminAssignment_(email, context) {
  const normEmail = normalizeEmail_(email);
  if (!normEmail || !context) return false;

  if (Array.isArray(context.assignments)) {
    for (let i = 0; i < context.assignments.length; i += 1) {
      const assignment = context.assignments[i];
      if (normalizeEmail_(assignment.email) === normEmail) {
        const orgCode = normalizeOrgCode_(assignment.orgCode);
        const orgNode = context.orgNodeMap ? context.orgNodeMap.get(orgCode) : null;
        if (orgNode) {
          const type = String(orgNode.type || '').trim();
          const level = Number(orgNode.level || 0);
          if (type === '行政' && level > 0 && level < 5) {
            return true;
          }
        }
      }
    }
  }

  if (Array.isArray(context.learners)) {
    const learner = context.learners.find((l) => normalizeEmail_(l.email) === normEmail);
    if (learner) {
      const type = String(learner.assignmentOrgType || '').trim();
      const level = Number(learner.assignmentOrgLevel || 0);
      if (type === '行政' && level > 0 && level < 5) {
        return true;
      }
      if (Array.isArray(learner.assignments)) {
        for (let j = 0; j < learner.assignments.length; j += 1) {
          const asgn = learner.assignments[j];
          const orgCode = normalizeOrgCode_(asgn.orgCode);
          const orgNode = context.orgNodeMap ? context.orgNodeMap.get(orgCode) : null;
          if (orgNode) {
            const aType = String(orgNode.type || '').trim();
            const aLevel = Number(orgNode.level || 0);
            if (aType === '行政' && aLevel > 0 && aLevel < 5) {
              return true;
            }
          }
        }
      }
    }
  }

  return false;
}

function resolveLearnerLevel5OrgCode_(learner, context, targetOrgCodeSet) {
  if (!learner) return null;
  const primaryCode = normalizeOrgCode_(learner.assignmentOrgCode);
  if (primaryCode && targetOrgCodeSet.has(primaryCode)) {
    return primaryCode;
  }

  if (Array.isArray(learner.assignments)) {
    for (let i = 0; i < learner.assignments.length; i += 1) {
      const c = normalizeOrgCode_(learner.assignments[i].orgCode);
      if (c && targetOrgCodeSet.has(c)) {
        return c;
      }
    }
  }

  if (context && Array.isArray(context.assignments)) {
    const normEmail = normalizeEmail_(learner.email);
    for (let i = 0; i < context.assignments.length; i += 1) {
      const asgn = context.assignments[i];
      if (normalizeEmail_(asgn.email) === normEmail) {
        const c = normalizeOrgCode_(asgn.orgCode);
        if (c && targetOrgCodeSet.has(c)) {
          return c;
        }
      }
    }
  }

  return null;
}

function isCaseStaffOrgCode_(orgCode) {
  const cleanCode = normalizeOrgCode_(orgCode);
  return cleanCode === 'GRP-CO' || cleanCode.startsWith('GRP-CO-');
}

function classifyCaseStaffLeadRole_(title) {
  const cleanTitle = String(title || '').trim();
  if (/副組長|副長/.test(cleanTitle)) {
    return {
      roleType: 'deputy',
      roleLabel: '收案組副組長',
      rank: 2
    };
  }
  if (/組長|長/.test(cleanTitle)) {
    return {
      roleType: 'leader',
      roleLabel: '收案組組長',
      rank: 1
    };
  }
  return null;
}

function buildCaseStaffTeamLeadRecipients_(assignments) {
  const leadsByEmail = new Map();
  (assignments || []).forEach((assignment) => {
    const email = normalizeEmail_(assignment.email);
    if (normalizeOrgCode_(assignment.orgCode) !== 'GRP-CO') return;
    const roleInfo = classifyCaseStaffLeadRole_(assignment.title);
    if (!roleInfo || !email || !isValidEmail_(email)) return;
    if (leadsByEmail.has(email)) {
      const existing = leadsByEmail.get(email);
      if (roleInfo.rank < existing.rank) {
        leadsByEmail.set(email, {
          email,
          name: String(assignment.name || email).trim(),
          title: roleInfo.roleLabel,
          roleType: roleInfo.roleType,
          roleLabel: roleInfo.roleLabel,
          rank: roleInfo.rank
        });
      }
      return;
    }
    leadsByEmail.set(email, {
      email,
      name: String(assignment.name || email).trim(),
      title: roleInfo.roleLabel,
      roleType: roleInfo.roleType,
      roleLabel: roleInfo.roleLabel,
      rank: roleInfo.rank
    });
  });
  return Array.from(leadsByEmail.values()).sort((a, b) => a.rank - b.rank);
}

function resolveOrgGroupLeadRecipients_(groupOrCode, context, groupMembers) {
  if (!groupOrCode || !context) return [];
  const leads = [];
  const seenEmails = new Set();

  let targetCode = '';
  let managerEmail = '';
  let managerName = '';

  if (typeof groupOrCode === 'string') {
    targetCode = normalizeOrgCode_(groupOrCode);
    const node = context.orgNodeMap ? context.orgNodeMap.get(targetCode) : null;
    if (node) {
      managerEmail = node.managerEmail;
      managerName = node.managerName;
    }
  } else {
    targetCode = normalizeOrgCode_(groupOrCode.code || groupOrCode.orgCode);
    managerEmail = groupOrCode.managerEmail || (context.orgNodeMap && context.orgNodeMap.get(targetCode) ? context.orgNodeMap.get(targetCode).managerEmail : '');
    managerName = groupOrCode.managerName || (context.orgNodeMap && context.orgNodeMap.get(targetCode) ? context.orgNodeMap.get(targetCode).managerName : '');
  }

  // 1. 若為收案組 (GRP-CO 或收案駐站 GRP-CO-*)：CC 納入組長、副組長、駐站管理員
  if (isCaseStaffOrgCode_(targetCode)) {
    // 1-1. 收案組組長與副組長
    const caseLeads = buildCaseStaffTeamLeadRecipients_(context && context.assignments ? context.assignments : []);
    caseLeads.forEach((lead) => {
      const email = normalizeEmail_(lead.email);
      if (isValidEmail_(email) && !hasExecutiveAdminAssignment_(email, context) && !seenEmails.has(email)) {
        seenEmails.add(email);
        leads.push({
          email,
          name: lead.name || email,
          title: lead.roleLabel || lead.title || '組長',
          source: 'case_staff_lead'
        });
      }
    });

    // 1-2. 駐站管理員：
    const stationCodeSet = new Set();
    const membersToCheck = Array.isArray(groupMembers) && groupMembers.length > 0
      ? groupMembers
      : (context.learners || []).filter(l => isCaseStaffOrgCode_(l.assignmentOrgCode));

    membersToCheck.forEach(m => {
      if (isCaseStaffOrgCode_(m.assignmentOrgCode) && m.assignmentOrgCode !== 'GRP-CO') {
        stationCodeSet.add(normalizeOrgCode_(m.assignmentOrgCode));
      }
      if (Array.isArray(m.assignments)) {
        m.assignments.forEach(asgn => {
          if (isCaseStaffOrgCode_(asgn.orgCode) && asgn.orgCode !== 'GRP-CO') {
            stationCodeSet.add(normalizeOrgCode_(asgn.orgCode));
          }
        });
      }
    });

    if (context && Array.isArray(context.assignments)) {
      context.assignments.forEach((asgn) => {
        const c = normalizeOrgCode_(asgn.orgCode);
        if (c.startsWith('GRP-CO-')) {
          stationCodeSet.add(c);
          const mEmail = normalizeEmail_(asgn.managerEmail);
          if (mEmail && isValidEmail_(mEmail) && !hasExecutiveAdminAssignment_(mEmail, context) && !seenEmails.has(mEmail)) {
            seenEmails.add(mEmail);
            const node = context.orgNodeMap ? context.orgNodeMap.get(c) : null;
            const stationName = (node && node.name) || asgn.orgName || '駐站';
            leads.push({
              email: mEmail,
              name: asgn.managerName || mEmail,
              title: `${stationName}駐站管理員`,
              source: 'station_manager'
            });
          }
        }
      });
    }

    stationCodeSet.forEach(stationCode => {
      const node = context && context.orgNodeMap ? context.orgNodeMap.get(stationCode) : null;
      if (node && isValidEmail_(node.managerEmail)) {
        const mEmail = normalizeEmail_(node.managerEmail);
        if (!hasExecutiveAdminAssignment_(mEmail, context) && !seenEmails.has(mEmail)) {
          seenEmails.add(mEmail);
          leads.push({
            email: mEmail,
            name: node.managerName || mEmail,
            title: `${node.name || '駐站'}駐站管理員`,
            source: 'station_manager'
          });
        }
      }
    });

    return leads;
  }

  // 2. 一般組別
  if (managerEmail && isValidEmail_(managerEmail)) {
    const email = normalizeEmail_(managerEmail);
    if (!hasExecutiveAdminAssignment_(email, context) && !seenEmails.has(email)) {
      leads.push({
        email,
        name: managerName || '組長',
        title: '組長'
      });
      seenEmails.add(email);
    }
  }

  const checkTitle = (title) => {
    const t = String(title || '').trim();
    if (t.includes('組長') || t.includes('副組長') || t.includes('主任')) {
      return t;
    }
    return null;
  };

  // 優先從 assignments 尋找
  if (Array.isArray(context.assignments)) {
    context.assignments.forEach((asgn) => {
      if (normalizeOrgCode_(asgn.orgCode) !== targetCode) return;
      const email = normalizeEmail_(asgn.email);
      if (!email || seenEmails.has(email) || !isValidEmail_(email)) return;
      if (hasExecutiveAdminAssignment_(email, context)) return;
      const matchedTitle = checkTitle(asgn.title);
      if (matchedTitle) {
        seenEmails.add(email);
        leads.push({
          email,
          name: asgn.name || '組長',
          title: matchedTitle
        });
      }
    });
  }

  // 兜底從 learners 尋找
  (context.learners || []).forEach((learner) => {
    const email = normalizeEmail_(learner.email);
    if (!email || seenEmails.has(email) || !isValidEmail_(email)) return;
    if (hasExecutiveAdminAssignment_(email, context)) return;

    let isMatch = false;
    let leadTitle = '';

    const primaryTitle = normalizeOrgCode_(learner.assignmentOrgCode) === targetCode ? checkTitle(learner.assignmentTitle) : null;
    if (primaryTitle) {
      isMatch = true;
      leadTitle = primaryTitle;
    } else if (Array.isArray(learner.assignments)) {
      for (let i = 0; i < learner.assignments.length; i += 1) {
        const asgn = learner.assignments[i];
        if (normalizeOrgCode_(asgn.orgCode) === targetCode) {
          const t = checkTitle(asgn.title);
          if (t) {
            isMatch = true;
            leadTitle = t;
            break;
          }
        }
      }
    }

    if (isMatch) {
      seenEmails.add(email);
      leads.push({
        email,
        name: learner.name || '組長',
        title: leadTitle || '組長'
      });
    }
  });

  return leads;
}

function buildLeadershipReminderIndividualTemplate_(courseTitle) {
  const safeCourseTitle = escapeHtml_(courseTitle || '資訊安全暨個資保護教育訓練');
  return {
    subject: `【重要提醒】請撥冗完成${safeCourseTitle}教育訓練`,
    htmlBody: [
      '<p>{{姓名}} 長官/主管 您好：</p>',
      '<p>依據《資通安全責任等級分級辦法》及第三方國際標準驗證要求，全體同仁每年均需完成資通安全通識教育訓練。</p>',
      `<p>系統顯示您目前尚未完成<strong>${safeCourseTitle}</strong>課程與評量，特此溫馨提醒。鑑於長官主管兼負政策審議、管理審查及督導推動之重責，敬請撥冗於期限內完成相關要求。</p>`,
      '<p>您目前的訓練資訊如下：<br>',
      '所屬單位：{{單位}}<br>',
      '職稱：{{職稱}}<br>',
      '目前狀態：{{訓練狀態}}<br>',
      '修課期限：請於 {{修課期限}} 以前完成</p>',
      buildNotificationWatchReminderHtml_(),
      buildNotificationLoginReminderHtml_(),
      '<p><a href="{{上課網址}}">前往上課</a></p>',
      buildNotificationAutoReplyFooterHtml_()
    ].join('')
  };
}

function buildLeadershipReminderGenericTemplate_(courseTitle) {
  const safeCourseTitle = escapeHtml_(courseTitle || '資訊安全暨個資保護教育訓練');
  return {
    subject: `【重要提醒】請長官、主管撥冗完成${safeCourseTitle}教育訓練`,
    htmlBody: [
      '<p>長官、主管們好：</p>',
      '<p>依據《資通安全責任等級分級辦法》及第三方國際標準驗證要求，每年需持續落實資訊安全與個資保護管理要求。</p>',
      `<p>提醒各位長官主管，本年度「<strong>${safeCourseTitle}</strong>」線上課程目前尚有長官主管未完成，鑑於長官主管肩負管理審查與督導重任，敬請尚未完成的長官與主管撥冗安排時間完成影片觀看與課後測驗。</p>`,
      '<p><strong>修課說明：</strong><br>',
      '及格標準：觀看滿指定時數，並通過課後測驗（評量 70 分以上為及格）<br>',
      '修課期限：請於 {{修課期限}} 以前完成</p>',
      buildNotificationWatchReminderHtml_(),
      buildNotificationLoginReminderHtml_(),
      '<p><a href="{{上課網址}}">前往上課</a></p>',
      buildNotificationAutoReplyFooterHtml_()
    ].join('')
  };
}

function buildOrgGroupReminderTemplate_(courseTitle) {
  const safeCourseTitle = escapeHtml_(courseTitle || '資訊安全暨個資保護教育訓練');
  return {
    subject: `【重要提醒】{{組別名稱}} - ${safeCourseTitle}未完成同仁上課通知`,
    htmlBody: [
      '<p>{{組別名稱}} 各位同仁 您好：</p>',
      `<p>提醒您，本年度「<strong>${safeCourseTitle}</strong>」目前尚有同仁未完成課程或測驗，請尚未完課之同仁儘速安排時間完成。</p>`,
      '<p><strong>截至目前本組尚未完課同仁清單：</strong></p>',
      '{{未完成清單}}',
      '<p><strong>修課說明：</strong><br>',
      '及格標準：觀看滿指定時數，並通過課後測驗（評量 70 分以上為及格）<br>',
      '修課期限：請於 {{修課期限}} 以前完成</p>',
      buildNotificationWatchReminderHtml_(),
      buildNotificationLoginReminderHtml_(),
      '<p><a href="{{上課網址}}">前往上課</a></p>',
      buildNotificationAutoReplyFooterHtml_()
    ].join('')
  };
}

function buildOrgGroupInitialTemplate_(courseTitle) {
  const safeCourseTitle = escapeHtml_(courseTitle || '資訊安全暨個資保護教育訓練');
  return {
    subject: `【教育訓練通知】{{組別名稱}} - ${safeCourseTitle}線上課程開課說明`,
    htmlBody: [
      '<p>{{組別名稱}} 各位同仁 您好：</p>',
      `<p>因應外部稽核與法規要求，本年度「<strong>${safeCourseTitle}</strong>」線上課程已開放觀看與測驗，請各位同仁於期限內撥冗完成相關要求。</p>`,
      '<p><strong>課程資訊：</strong><br>',
      `課程名稱：${safeCourseTitle}<br>`,
      '及格標準：觀看滿指定時數，並通過課後測驗（評量 70 分以上為及格）<br>',
      '修課期限：請於 {{修課期限}} 以前完成</p>',
      buildNotificationWatchReminderHtml_(),
      buildNotificationLoginReminderHtml_(),
      '<p><a href="{{上課網址}}">前往上課</a></p>',
      '<p>※ 本信件同步副本（CC）該組組長協助宣導知悉。</p>',
      buildNotificationAutoReplyFooterHtml_()
    ].join('')
  };
}

function buildLeadershipAnnouncementNotificationTemplate_(courseTitle, isIndividual) {
  const safeCourseTitle = escapeHtml_(courseTitle || '資訊安全暨個資保護教育訓練');
  const greeting = isIndividual ? '<p>{{姓名}} 長官/主管 您好：</p>' : '<p>長官、主管們好：</p>';
  return {
    subject: `【教育訓練通知】${safeCourseTitle}`,
    htmlBody: [
      greeting,
      `<p>依據《資通安全責任等級分級辦法》，公務機關及特定非公務機關人員（含約聘僱）每年須完成至少 3 小時之資通安全通識教育訓練。另臺灣人體生物資料庫每年亦須通過 ISO27001 與 ISO27701 第三方國際標準驗證，須持續就資訊安全暨個人資料保護管理系統範圍內之政策、制度及作業規範進行宣導，並確保相關管理措施符合組織實際運作情形。為配合前述法規要求與制度推動，本次已安排辦理<strong>${safeCourseTitle}</strong>。</p>`,
      '<p>鑑於長官與主管們同時肩負資訊安全暨個人資料保護委員會召集人或委員之職責，需參與政策審議、資源協調、管理審查、稽核督導及制度推動等事項。為使召集人與委員充分了解臺灣人體生物資料庫之資訊安全與個人資料保護相關政策、管理要求及執行重點，特誠摯邀請長官撥冗參與本次課程。</p>',
      '<p>本次課程可同時列計資安三小時與個資保護教育訓練時數。請先完成課程影片觀看，再進行評量；評量 70 分以上為及格，並請於 {{修課期限}} 以前完成相關課程與測驗。</p>',
      buildNotificationWatchReminderHtml_(),
      buildNotificationLoginReminderHtml_(),
      '<p><a href="{{上課網址}}">前往上課</a></p>',
      '<p>敬請撥冗參與。</p>',
      buildNotificationAutoReplyFooterHtml_()
    ].join('')
  };
}

function buildLeadershipAnnouncementSummaryTemplate_(courseTitle, isIndividual) {
  const safeCourseTitle = escapeHtml_(courseTitle || '資訊安全暨個資保護教育訓練');
  const greeting = isIndividual ? '<p>{{姓名}} 長官/主管 您好：</p>' : '<p>長官、主管們好：</p>';
  return {
    subject: `【教育訓練通知】${safeCourseTitle}`,
    htmlBody: [
      greeting,
      `<p>依據《資通安全責任等級分級辦法》，公務機關及特定非公務機關人員（含約聘僱）每年須完成至少 3 小時之資通安全通識教育訓練。另因臺灣人體生物資料庫每年需通過 ISO27001 與 ISO27701 第三方國際標準驗證，故已安排辦理<strong>${safeCourseTitle}</strong>。</p>`,
      '<p>鑑於長官與主管身為資訊安全暨個人資料保護委員會召集人或委員，需了解本庫資訊安全與個人資料保護相關政策、管理要求及制度推動重點，以利後續政策審議、管理審查與督導作業。</p>',
      '<p>本次課程可同時列計資安三小時與個資保護教育訓練時數。請先完成課程影片觀看，再進行評量；評量 70 分以上為及格，並請於 {{修課期限}} 以前完成相關課程與測驗。</p>',
      buildNotificationWatchReminderHtml_(),
      buildNotificationLoginReminderHtml_(),
      '<p><a href="{{上課網址}}">前往上課</a></p>',
      buildNotificationAutoReplyFooterHtml_()
    ].join('')
  };
}

function buildOrgGroupIncompleteListHtml_(learners) {
  if (!learners || learners.length === 0) {
    return '<p style="color: #64748b; font-size: 13px;">（目前本組尚無未完成人員）</p>';
  }
  const rowsHtml = learners.map((learner) => {
    const statusLabel = learner.statusLabel || (learner.status === 'not_started' ? '未開始' : (learner.status === 'in_progress' ? '觀看中' : '待測驗'));
    const watchedText = typeof learner.watchedPercent === 'number' ? `${learner.watchedPercent}%` : '0%';
    const rawScore = learner.bestScore;
    const numScore = (rawScore !== null && rawScore !== undefined && rawScore !== '') ? Number(rawScore) : NaN;
    const scoreText = (!isNaN(numScore) && numScore > 0) ? `${numScore}分` : '尚未測驗';
    return '<tr>' +
      '<td style="padding: 6px 10px; border: 1px solid #cbd5e1;">' + escapeHtml_(learner.name) + '</td>' +
      '<td style="padding: 6px 10px; border: 1px solid #cbd5e1;">' + escapeHtml_(learner.assignmentTitle || '-') + '</td>' +
      '<td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: center;">' + escapeHtml_(statusLabel) + '</td>' +
      '<td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: center;">' + escapeHtml_(watchedText) + '</td>' +
      '<td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: center;">' + escapeHtml_(scoreText) + '</td>' +
      '</tr>';
  }).join('');

  return '<table style="border-collapse: collapse; width: 100%; max-width: 600px; font-size: 13px; margin: 10px 0; font-family: sans-serif; border: 1px solid #cbd5e1;">' +
    '<thead>' +
    '<tr style="background-color: #f1f5f9; color: #334155; text-align: left;">' +
    '<th style="padding: 8px 10px; border: 1px solid #cbd5e1;">姓名</th>' +
    '<th style="padding: 8px 10px; border: 1px solid #cbd5e1;">職稱</th>' +
    '<th style="padding: 8px 10px; border: 1px solid #cbd5e1; text-align: center;">受訓狀態</th>' +
    '<th style="padding: 8px 10px; border: 1px solid #cbd5e1; text-align: center;">觀看進度</th>' +
    '<th style="padding: 8px 10px; border: 1px solid #cbd5e1; text-align: center;">測驗狀態</th>' +
    '</tr>' +
    '</thead>' +
    '<tbody>' +
    rowsHtml +
    '</tbody>' +
    '</table>';
}

/**
 * 解析 EMAIL_SHADOW_MAP 設定
 * 支援 JSON 格式或 "主信箱:副信箱1,副信箱2;主信箱2:副信箱3" 格式
 */
function parseEmailShadowMapConfig_(rawConfig) {
  if (!rawConfig) return {};
  const str = String(rawConfig).trim();
  if (!str) return {};

  if (str.startsWith('{')) {
    try {
      const parsed = JSON.parse(str);
      const res = {};
      Object.keys(parsed).forEach((k) => {
        const normKey = normalizeEmail_(k);
        if (!normKey) return;
        const val = parsed[k];
        const arr = (Array.isArray(val) ? val : [val])
          .map((item) => normalizeEmail_(item))
          .filter((item) => isValidEmail_(item));
        if (arr.length > 0) res[normKey] = arr;
      });
      return res;
    } catch (e) {
      // 若 JSON 解析失敗，繼續嘗試字串解析
    }
  }

  const res = {};
  const pairs = str.split(/[;\n]+/);
  pairs.forEach((pair) => {
    const trimmed = pair.trim();
    if (!trimmed) return;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) return;
    const primary = normalizeEmail_(trimmed.slice(0, colonIdx));
    if (!primary) return;
    const shadowsStr = trimmed.slice(colonIdx + 1);
    const shadows = shadowsStr.split(',')
      .map((item) => normalizeEmail_(item))
      .filter((item) => isValidEmail_(item));
    if (shadows.length > 0) {
      res[primary] = shadows;
    }
  });
  return res;
}

/**
 * 取得指定主信箱的影子信箱（若無則回傳空陣列）
 */
function resolveMentionShadowEmails_(email) {
  const norm = normalizeEmail_(email);
  if (!norm) return [];

  let rawConfig = '';
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
      rawConfig = PropertiesService.getScriptProperties().getProperty('EMAIL_SHADOW_MAP') || '';
    }
  } catch (e) {
    console.warn('讀取 Script Properties EMAIL_SHADOW_MAP 失敗:', e);
  }

  const map = parseEmailShadowMapConfig_(rawConfig);
  return map[norm] || [];
}

/**
 * 讀取 HMAC-SHA256 簽署密鑰
 * 優先讀取 Script Properties 中的 ACTION_SECRET 或 AUTH_SECRET_KEY
 */
function getHmacSecret_() {
  let secret = '';
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
      const props = PropertiesService.getScriptProperties();
      secret = props.getProperty('ACTION_SECRET') || props.getProperty('AUTH_SECRET_KEY') || '';
    }
  } catch (e) {
    console.warn('讀取 Script Properties 金鑰失敗:', e);
  }
  return secret || 'isms-education-capability-secret-fallback';
}

/**
 * 反查副信箱對應之公務主信箱
 * 若傳入之 email 為 EMAIL_SHADOW_MAP 中的副信箱，則反查並回傳其主信箱；否則回傳正規化後的原信箱。
 */
function resolveEffectiveEmail_(email) {
  const norm = normalizeEmail_(email);
  if (!norm) return '';

  let rawConfig = '';
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
      rawConfig = PropertiesService.getScriptProperties().getProperty('EMAIL_SHADOW_MAP') || '';
    }
  } catch (e) {
    console.warn('讀取 Script Properties EMAIL_SHADOW_MAP 失敗:', e);
  }

  const map = parseEmailShadowMapConfig_(rawConfig);
  if (map[norm]) return norm;

  const entries = Object.keys(map);
  for (let i = 0; i < entries.length; i += 1) {
    const primary = entries[i];
    const shadows = map[primary];
    if (Array.isArray(shadows) && shadows.includes(norm)) {
      return primary;
    }
  }
  return norm;
}

/**
 * 產生長官免登入專屬上課 HMAC-SHA256 簽章
 * @param {string} courseTitle - 課程名稱
 * @param {string} primaryEmail - 學員公務主信箱
 * @returns {string} 64 字元的 hex 簽章
 */
function generateCapabilityToken_(courseTitle, primaryEmail) {
  const normEmail = normalizeEmail_(primaryEmail);
  const title = String(courseTitle || 'default-course').trim();
  const payload = [title, 'education', normEmail].join('|');
  const secret = getHmacSecret_();

  if (typeof Utilities !== 'undefined' && Utilities.computeHmacSha256Signature) {
    const sigBytes = Utilities.computeHmacSha256Signature(payload, secret);
    return sigBytes.map((b) => ('0' + ((b & 0xff).toString(16))).slice(-2)).join('');
  }

  // Node.js 測試環境相容
  try {
    const nodeCrypto = (typeof require !== 'undefined')
      ? require('crypto')
      : ((typeof process !== 'undefined' && process.getBuiltinModule) ? process.getBuiltinModule('crypto') : null);
    if (nodeCrypto && nodeCrypto.createHmac) {
      return nodeCrypto.createHmac('sha256', secret).update(payload).digest('hex');
    }
  } catch (e) {}

  return '';
}

/**
 * 組裝學員專屬免登入 HMAC-SHA256 Capability 上課網址
 * 自動去除 URL 原有的 query parameters (如 ?page=mention)，精準指向上課首頁
 * @param {string} baseUrl - 基礎 Web App 網址
 * @param {string} courseTitle - 課程名稱
 * @param {string} primaryEmail - 學員公務主信箱
 * @returns {string} 包含 op 與 auth 簽章的專屬網址
 */
function buildLearnerCapabilityUrl_(baseUrl, courseTitle, primaryEmail) {
  const rawUrl = String(baseUrl || '').trim();
  if (!rawUrl || rawUrl === '#') return '#';
  const cleanUrl = rawUrl.split('?')[0];
  const normEmail = normalizeEmail_(primaryEmail);
  if (!normEmail) return cleanUrl;
  const token = generateCapabilityToken_(courseTitle, normEmail);
  if (!token) return cleanUrl;
  return cleanUrl + '?op=' + encodeURIComponent(normEmail) + '&auth=' + encodeURIComponent(token);
}

/**
 * 產生影子信箱專屬直達轉派提示橫幅 HTML
 * @param {string} learnerName - 學員姓名
 * @returns {string} HTML 提示區塊
 */
function buildShadowForwardingNoticeHtml_(learnerName) {
  const safeName = escapeHtml_(learnerName || '長官/同仁');
  return [
    '<div style="background-color: #fef3c7; border: 1px solid #fcd34d; border-radius: 6px; padding: 12px; margin: 12px 0 16px 0; font-size: 13px; color: #92400e; line-height: 1.5; font-family: sans-serif;">',
    '<strong>非公務信箱專屬轉派通知</strong><br>',
    '此信件為系統自動同步轉派至您的私人信箱。您可直接點擊下方「前往上課」專屬連結，使用手機或個人行動裝置直接上課與測驗，系統將自動以您的公務身分（<strong>' + safeName + '</strong>）記錄上課進度與測驗成績，無需登入 Google 組織帳號。',
    '</div>'
  ].join('');
}

/**
 * 解析最權威之 Web App 基礎網址 (優先採用伺服端 ScriptApp.getService().getUrl())
 * 嚴格防範 Google iframe 沙盒網址 (*.googleusercontent.com) 污染對外發信連結
 * @param {string} [fallbackUrl] - 備用 URL
 * @returns {string} 乾淨之 Web App 進入點網址
 */
function resolveBaseCourseUrl_(fallbackUrl) {
  let url = '';
  try {
    if (typeof ScriptApp !== 'undefined' && ScriptApp.getService) {
      url = ScriptApp.getService().getUrl() || '';
    }
  } catch (e) {}

  // 伺服端無值時（如無部署狀態或本機測試），檢查 fallbackUrl
  if (!url && fallbackUrl) {
    const raw = String(fallbackUrl).trim();
    // 排除 googleusercontent 沙盒域名
    if (raw && !raw.includes('googleusercontent.com')) {
      url = raw;
    }
  }

  // 剝除任何 query string (如 ?page=mention)
  if (url && url.includes('?')) {
    url = url.split('?')[0];
  }

  return url || '#';
}

/**
 * 將專屬 Capability URL 強制且精準地注入信件 HTML 內文
 * 支援替換 {{上課網址}} 佔位符，以及已固化之任意前往上課 <a> 標籤連結，並在頂部附加影子轉派橫幅
 * @param {string} htmlBody - 原始信件 HTML
 * @param {string} capUrl - 學員/長官專屬免登入 URL
 * @param {string} [noticeBanner] - 影子專屬提示橫幅 HTML
 * @returns {string} 注入後的完整 HTML
 */
function injectCapabilityUrlIntoHtmlBody_(htmlBody, capUrl, noticeBanner) {
  let body = String(htmlBody || '');
  if (body.includes('{{上課網址}}')) {
    body = body.replace(/\{\{上課網址\}\}/g, capUrl);
  } else {
    // 匹配包含「前往上課」文字的 <a> 標籤，將其 href 強制替換為 capUrl
    const regex = /<a\s+([^>]*?)href=["'][^"']*?["']([^>]*?)>(\s*前往上課\s*)<\/a>/gi;
    if (regex.test(body)) {
      body = body.replace(regex, '<a $1href="' + capUrl + '"$2>$3</a>');
    } else {
      // 若連「前往上課」文字都找不到，附加至最末尾作為獨立上課按鈕
      body += '<p style="margin-top: 16px;"><a href="' + capUrl + '" style="display: inline-block; padding: 10px 18px; background-color: #4f46e5; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: bold;">專屬免登入前往上課</a></p>';
    }
  }

  // 置換登入提醒為影子專屬免登入提醒
  const shadowReminder = buildNotificationShadowLoginReminderHtml_();
  const loginReminderRegex = /<(p|div)[^>]*>\s*※\s*登入提醒[\s\S]*?<\/\1>/gi;
  if (loginReminderRegex.test(body)) {
    body = body.replace(loginReminderRegex, shadowReminder);
  }

  return (noticeBanner || '') + body;
}

/**
 * 驗證長官免登入專屬上課 HMAC-SHA256 簽章
 * @param {string} courseTitle - 課程名稱
 * @param {string} opEmail - 操作者信箱 (主信箱或副信箱)
 * @param {string} signature - 簽章字串
 * @returns {boolean}
 */
function verifyCapabilityToken_(courseTitle, opEmail, signature) {
  const normOp = normalizeEmail_(opEmail);
  const sig = String(signature || '').trim().toLowerCase();
  if (!normOp || !sig) return false;

  const effectiveEmail = resolveEffectiveEmail_(normOp);
  const expectedToken = generateCapabilityToken_(courseTitle, effectiveEmail);
  return sig === expectedToken.toLowerCase();
}

/**
 * 驗證學員專屬 Capability Token 存取權限（Default-Deny）
 * @param {string} courseTitle - 課程名稱
 * @param {string} opEmail - 操作者信箱 (主信箱或副信箱)
 * @param {string} signature - 簽章字串
 * @param {Object} [options] - 可選選項，如 options.context
 * @returns {{ success: boolean, effectiveEmail: string, name: string }}
 */
function validateLearnerCapabilityAccess_(courseTitle, opEmail, signature, options) {
  const normOp = normalizeEmail_(opEmail);
  const sig = String(signature || '').trim();
  if (!normOp || !sig) {
    throw new Error('未提供完整的操作者信箱或認證簽章');
  }

  const effectiveEmail = resolveEffectiveEmail_(normOp);

  // 1. 檢查是否名列 EMAIL_SHADOW_MAP
  const shadowEmails = resolveMentionShadowEmails_(effectiveEmail);
  if (!shadowEmails || shadowEmails.length === 0) {
    throw new Error('您的帳號未配置影子認證轉派權限');
  }

  // 3. 取得人事與課程 context (提早取得以支援試算表偵測之年度課程名稱比對)
  const context = (options && options.context) || buildMentionContext_(options);

  // 2. 驗證 HMAC 簽章 (支援傳入名稱、context 偵測名稱、預設名稱)
  const candidateTitles = [
    courseTitle,
    context && context.courseTitle,
    typeof MENTION_CONFIG !== 'undefined' ? MENTION_CONFIG.defaultCourseTitle : '',
    '資訊安全暨個資保護教育訓練'
  ].filter((t, idx, arr) => t && arr.indexOf(t) === idx);

  const isValidSig = candidateTitles.some((title) => verifyCapabilityToken_(title, normOp, sig));
  if (!isValidSig) {
    throw new Error('認證簽章不正確或已被竄改');
  }

  // 3. 檢查人事主檔確保存在且非離職
  const learner = (context && context.learners ? context.learners : []).find((l) => normalizeEmail_(l.email) === effectiveEmail);
  if (!learner) {
    throw new Error('在人事資料庫中找不到您的帳號（' + effectiveEmail + '）');
  }
  if (String(learner.personnelStatus || '').trim() === '離職') {
    throw new Error('該人員帳號在人事主檔已註記為離職，存取權限已終止');
  }

  return {
    success: true,
    effectiveEmail,
    name: learner.name || '',
    courseTitle: (context && context.courseTitle) || courseTitle || ''
  };
}

/**
 * 統一解析當前請求之有效認證身分
 * 優先檢查 payload.authContext (若帶有 isShadowAuth 且簽章合法)；否則退回 Google Session
 * @param {Object} payload - API 請求承載物件
 * @param {string} [courseTitle] - 課程名稱 (可選)
 * @param {Object} [options] - 可選選項
 * @returns {{ email: string, isShadowAuth: boolean, authOp: string, name: string }}
 */
function resolveAuthenticatedUser_(payload, courseTitle, options) {
  const authContext = payload && payload.authContext ? payload.authContext : null;
  if (authContext && authContext.isShadowAuth && authContext.op && authContext.auth) {
    const title = courseTitle || (options && options.courseTitle) || (typeof MENTION_CONFIG !== 'undefined' && MENTION_CONFIG.defaultCourseTitle) || '115年度資訊安全暨個人資料保護教育訓練';
    const res = validateLearnerCapabilityAccess_(title, authContext.op, authContext.auth, options);
    return {
      email: res.effectiveEmail,
      isShadowAuth: true,
      authOp: normalizeEmail_(authContext.op),
      name: res.name || ''
    };
  }

  const sessionEmail = normalizeEmail_(getCurrentUserEmail());
  return {
    email: sessionEmail,
    isShadowAuth: false,
    authOp: '',
    name: ''
  };
}

function parseDashboardTimestampMs_(value) {
  const raw = String(value || '').trim();
  if (!raw) return 0;
  const parsed = new Date(raw);
  const time = parsed.getTime();
  return Number.isNaN(time) ? 0 : time;
}

function compareDashboardTimestamps_(left, right) {
  const leftMs = parseDashboardTimestampMs_(left);
  const rightMs = parseDashboardTimestampMs_(right);
  if (leftMs === rightMs) return 0;
  return leftMs > rightMs ? 1 : -1;
}

function getLatestTimestampString_(left, right) {
  if (!left && !right) return '';
  if (!left) return String(right || '').trim();
  if (!right) return String(left || '').trim();
  return compareDashboardTimestamps_(left, right) >= 0 ? String(left).trim() : String(right).trim();
}

/**
 * 建立通知所需的資料上下文
 */
function resolveMentionReportingCourse_(payload) {
  const legacyId = LEGACY_LEARNER_COURSE.courseId;
  const courseId = payload?.courseId ?? legacyId;
  const spreadsheet = typeof SpreadsheetApp === 'undefined'
    ? null : SpreadsheetApp.getActiveSpreadsheet?.();
  const published = spreadsheet ? readPublishedCourses_(spreadsheet) : new Map();
  const course = published.get(courseId);
  if (!course && courseId !== legacyId) throw new Error('找不到已發布的課程。');
  const courses = Array.from(published.values(), ({ metadata }) => ({
    courseId: metadata.courseId, title: metadata.title
  }));
  if (!published.has(legacyId)) courses.unshift({
    courseId: legacyId, title: LEGACY_LEARNER_COURSE.title
  });
  return { courseId, course, courses, spreadsheet };
}

function buildMentionCourseContext_(payload) {
  const selection = resolveMentionReportingCourse_(payload);
  const { course, courseId, spreadsheet } = selection;
  const context = buildMentionContext_({ skipLegacyLearning: Boolean(course) });
  if (!course) return { ...context, ...selection, courseId };
  const states = readCourseLearningStates_(spreadsheet, course);
  const required = new Set(course.requiredEmails.map(normalizeEmail_));
  const people = new Map(context.learners.map((learner) => [learner.email, learner]));
  const reportEmails = new Set(required);
  states.forEach((state, email) => {
    if (state.status === 'completed') reportEmails.add(email);
  });
  const requiredWatchSeconds = course.metadata.watchMinutes * 60;
  const learners = Array.from(reportEmails, (email) => {
    const learner = people.get(email);
    const state = states.get(email);
    const watchedSecondsCount = state?.watchedSeconds || 0;
    const attempts = state?.attempts || [];
    const latest = attempts.reduce((previous, attempt) =>
      compareDashboardTimestamps_(attempt.date, previous?.date) >= 0 ? attempt : previous, null);
    let lastActivityAt = latest?.date || '';
    state?.progressByVideo?.forEach((progress) => {
      lastActivityAt = getLatestTimestampString_(lastActivityAt, progress.updatedAt);
    });
    const status = state?.status === 'completed' ? 'completed'
      : state?.status === 'assessment_pending' ? 'pending_quiz'
      : watchedSecondsCount || attempts.length ? 'in_progress' : 'not_started';
    return {
      ...learner, email, name: learner?.name || email, hasPersonnel: Boolean(learner),
      required: required.has(email), status,
      statusLabel: { completed: '已完成', pending_quiz: '待通過評量', in_progress: '進行中', not_started: '未開始' }[status],
      watchedSecondsCount, watchedPercent: Math.min(100, Math.round(watchedSecondsCount / requiredWatchSeconds * 100)),
      watchCompleted: watchedSecondsCount >= requiredWatchSeconds, hasPassed: status === 'completed',
      bestScore: attempts.reduce((max, attempt) => Math.max(max, attempt.score), 0),
      latestScore: latest?.score ?? null, latestResult: latest ? (latest.passed ? '通過' : '未通過') : '',
      attemptCount: attempts.length, lastActivityAt
    };
  });
  return { ...context, ...selection, learners, personnel: people, courseId,
    courseTitle: course.metadata.title, requiredWatchSeconds };
}

function mentionCourseUrl_(context, fallbackUrl) {
  const base = resolveBaseCourseUrl_(fallbackUrl);
  return base === '#' || context.courseId === LEGACY_LEARNER_COURSE.courseId
    ? base : base + '?courseId=' + encodeURIComponent(context.courseId);
}

function buildMentionCourseTemplate_(templateType, deliveryMode) {
  const initial = templateType !== 'org_group_reminder' && templateType !== 'leadership_reminder';
  const group = templateType.startsWith('org_group_');
  const greeting = group ? '{{組別名稱}} 各位同仁 您好：'
    : deliveryMode === 'individual' ? '{{姓名}} 長官/主管 您好：' : '長官、主管們好：';
  return {
    subject: (initial ? '【開課通知】' : '【修課提醒】') + (group ? '{{組別名稱}} - ' : '') + '{{課程名稱}}',
    htmlBody: '<p>' + greeting + '</p><p>請於 {{修課期限}} 前完成「<strong>{{課程名稱}}</strong>」。' +
      '應觀看 {{應觀看分鐘數}} 分鐘，評量 {{及格分數}} 分以上為及格。</p>' +
      (templateType === 'org_group_reminder' ? '{{未完成清單}}' : '') +
      '<p><a href="{{上課網址}}">前往上課</a></p>' +
      buildNotificationLoginReminderHtml_() + buildNotificationAutoReplyFooterHtml_()
  };
}

function fillMentionCourseRules_(htmlBody, course) {
  if (!course) return htmlBody;
  return htmlBody.replace(/\{\{應觀看分鐘數\}\}/g, String(course.metadata.watchMinutes))
    .replace(/\{\{及格分數\}\}/g, String(course.metadata.passingScore));
}

function buildMentionNotificationContext_(payload) {
  const context = buildMentionCourseContext_(payload);
  if (!context.course) return context;
  const initial = ['org_group_initial', 'leadership_announcement', 'leadership_announcement_summary'].includes(payload.templateType);
  context.requiredTargets = context.learners.filter((learner) => learner.required && (initial || learner.status !== 'completed'));
  context.learners = context.requiredTargets.filter((learner) => learner.hasPersonnel);
  context.shadowAllowed = context.courseId === LEGACY_LEARNER_COURSE.courseId;
  return context;
}

function mentionNotificationScope_(context, recipients) {
  if (!context.course) return { courseId: context.courseId };
  const addressed = new Set(recipients.map((recipient) => normalizeEmail_(recipient.email)));
  const unsendableCount = context.requiredTargets.filter((learner) => !addressed.has(learner.email)).length;
  return { courseId: context.courseId, unsendableCount };
}

function buildMentionContext_(options) {
  const opts = options || {};
  if (opts.context) return opts.context;

  const capturedRows = opts.sourceRows || null;
  let personnelRows = capturedRows && Array.isArray(capturedRows.personnelRows)
    ? capturedRows.personnelRows
    : [];
  let assignmentRows = capturedRows && Array.isArray(capturedRows.assignmentRows)
    ? capturedRows.assignmentRows
    : [];
  let orgRows = capturedRows && Array.isArray(capturedRows.orgRows)
    ? capturedRows.orgRows
    : [];
  let trainingRows = capturedRows && Array.isArray(capturedRows.trainingRows)
    ? capturedRows.trainingRows
    : [];
  let progressRows = capturedRows && Array.isArray(capturedRows.progressRows)
    ? capturedRows.progressRows
    : [];

  if (!capturedRows) {
    let masterSS = null;
    let activeSS = null;
    try {
      if (typeof getMasterSpreadsheet_ === 'function') {
        masterSS = getMasterSpreadsheet_();
      }
    } catch (e) {
      console.warn('讀取 masterSS 失敗:', e && e.message ? e.message : e);
    }

    try {
      if (typeof SpreadsheetApp !== 'undefined' && SpreadsheetApp.getActiveSpreadsheet) {
        activeSS = SpreadsheetApp.getActiveSpreadsheet();
      }
    } catch (e) {
      console.warn('讀取 activeSS 失敗:', e && e.message ? e.message : e);
    }

    const primaryMasterSS = masterSS || activeSS;
    const primaryTrainingSS = activeSS || masterSS;

    const getSheetSafe = (sheetName) => {
      let sheet = primaryMasterSS ? primaryMasterSS.getSheetByName(sheetName) : null;
      if (!sheet && primaryTrainingSS) {
        sheet = primaryTrainingSS.getSheetByName(sheetName);
      }
      return sheet;
    };

    const pSheet = getSheetSafe(MENTION_CONFIG.personnelSheetName);
    if (pSheet && pSheet.getLastRow() >= 1) personnelRows = pSheet.getDataRange().getDisplayValues();

    const aSheet = getSheetSafe(MENTION_CONFIG.assignmentSheetName);
    if (aSheet && aSheet.getLastRow() >= 1) assignmentRows = aSheet.getDataRange().getDisplayValues();

    const oSheet = getSheetSafe(MENTION_CONFIG.orgSheetName);
    if (oSheet && oSheet.getLastRow() >= 1) orgRows = oSheet.getDataRange().getDisplayValues();

    if (!opts.skipLegacyLearning) {
      const qSheet = getSheetSafe(MENTION_CONFIG.quizRecordSheetName);
      if (qSheet && qSheet.getLastRow() >= 1) trainingRows = qSheet.getDataRange().getDisplayValues();

      const prSheet = getSheetSafe(MENTION_CONFIG.progressSheetName);
      if (prSheet && prSheet.getLastRow() >= 1) progressRows = prSheet.getDataRange().getDisplayValues();
    }
  }

  const orgNodes = [];
  const orgNodeMap = new Map();
  if (orgRows.length > 1) {
    for (let i = 1; i < orgRows.length; i += 1) {
      const row = orgRows[i];
      // 試算表標準結構: A:類型(type), B:層級(level), C:代碼(code), D:名稱(name), E:別名, F:父代碼, G:主管信箱, H:主管姓名
      // 同時兼容 mock 格式 (row[0]=code, row[1]=level, row[2]=name, row[3]=type)
      let type = '';
      let code = '';
      let level = Number(row[1] || 0);
      let name = '';
      let parentCode = '';
      let managerEmail = '';
      let managerName = '';

      const knownTypes = ['行政', '合作單位', '醫事', '委員會'];
      if (knownTypes.includes(String(row[0] || '').trim()) || row[2]) {
        type = String(row[0] || '').trim();
        code = normalizeOrgCode_(row[2] || row[0]);
        name = String(row[3] || row[2] || '').trim();
        parentCode = normalizeOrgCode_(row[5] || row[4]);
        managerEmail = normalizeEmail_(row[6] || row[5]);
        managerName = String(row[7] || row[6] || '').trim();
      } else {
        code = normalizeOrgCode_(row[0]);
        name = String(row[2] || '').trim();
        type = String(row[3] || '').trim();
        parentCode = normalizeOrgCode_(row[4]);
        managerEmail = normalizeEmail_(row[5]);
        managerName = String(row[6] || '').trim();
      }

      if (!code) continue;
      const node = {
        code,
        level,
        name,
        type,
        parentCode,
        managerEmail,
        managerName
      };
      orgNodes.push(node);
      orgNodeMap.set(code, node);
    }
  }

  const assignments = [];
  const assignmentsByEmail = new Map();
  if (assignmentRows.length > 1) {
    for (let i = 1; i < assignmentRows.length; i += 1) {
      const row = assignmentRows[i];
      const email = normalizeEmail_(row[0]);
      if (!email) continue;
      const orgCode = normalizeOrgCode_(row[2]);
      const node = orgNodeMap.get(orgCode);
      const item = {
        email,
        name: String(row[1] || '').trim(),
        orgCode,
        orgName: String(row[3] || (node ? node.name : '')).trim(),
        title: String(row[4] || '').trim(),
        managerEmail: normalizeEmail_(row[5]),
        managerName: String(row[6] || '').trim(),
        assignmentType: '主職',
        type: node ? node.type : '',
        level: node ? node.level : 0
      };
      assignments.push(item);
      if (!assignmentsByEmail.has(email)) assignmentsByEmail.set(email, []);
      assignmentsByEmail.get(email).push(item);
    }
  }

  const quizByEmail = new Map();
  let detectedCourseTitle = '';
  if (trainingRows.length > 1) {
    for (let i = 1; i < trainingRows.length; i += 1) {
      const row = trainingRows[i];
      const email = normalizeEmail_(row[2]);
      if (!email) continue;
      const courseTitle = String(row[3] || '').trim();
      if (courseTitle && !detectedCourseTitle) detectedCourseTitle = courseTitle;
      const score = Number(row[4] || 0);
      const result = String(row[5] || '').trim();
      const timestamp = String(row[0] || '').trim();
      if (!quizByEmail.has(email)) {
        quizByEmail.set(email, {
          hasPassed: false,
          bestScore: 0,
          attemptCount: 0,
          latestScore: null,
          latestResult: '',
          latestAttemptAt: ''
        });
      }
      const q = quizByEmail.get(email);
      q.attemptCount += 1;
      if (score > q.bestScore) q.bestScore = score;
      if (result === '通過' || score >= MENTION_CONFIG.passingScore) q.hasPassed = true;
      if (!q.latestAttemptAt || compareDashboardTimestamps_(timestamp, q.latestAttemptAt) >= 0) {
        q.latestAttemptAt = timestamp;
        q.latestScore = score;
        q.latestResult = result;
      }
    }
  }

  const progressByEmail = new Map();
  if (progressRows.length > 1) {
    for (let i = 1; i < progressRows.length; i += 1) {
      const row = progressRows[i];
      const email = normalizeEmail_(row[0]);
      if (!email) continue;
      // 試算表「觀看進度」欄位: [0]Email, [1]課程, [2]影片ID, [3]已觀看區間, [4]已觀看秒數
      // 兼容可能將秒數置於 row[4] 或 row[2]
      const secVal = Number(row[4] !== undefined && row[4] !== '' ? row[4] : (row[2] || 0));
      const watchedSec = Number.isFinite(secVal) ? secVal : 0;
      const completed = watchedSec >= MENTION_CONFIG.requiredWatchSeconds;
      const updatedAt = String(row[6] || '').trim();
      if (!progressByEmail.has(email)) {
        progressByEmail.set(email, { watchedSec, completed, updatedAt });
      } else {
        const p = progressByEmail.get(email);
        if (watchedSec > p.watchedSec) p.watchedSec = watchedSec;
        p.completed = p.completed || completed;
        if (!p.updatedAt || compareDashboardTimestamps_(updatedAt, p.updatedAt) >= 0) {
          p.updatedAt = updatedAt;
        }
      }
    }
  }

  const learners = [];
  if (personnelRows.length > 1) {
    for (let i = 1; i < personnelRows.length; i += 1) {
      const row = personnelRows[i];
      const email = normalizeEmail_(row[0]);
      if (!email) continue;
      const name = String(row[1] || '').trim();
      const personnelStatus = String(row[2] || '').trim();
      if (personnelStatus === '離職') continue;
      const location = String(row[7] || '').trim();

      const userAssignments = assignmentsByEmail.get(email) || [];
      const primaryAsgn = userAssignments[0] || {};
      const orgNode = orgNodeMap.get(primaryAsgn.orgCode);

      const quiz = quizByEmail.get(email) || {
        hasPassed: false,
        bestScore: 0,
        attemptCount: 0,
        latestScore: null,
        latestResult: '',
        latestAttemptAt: ''
      };
      const prog = progressByEmail.get(email) || { watchedSec: 0, completed: false, updatedAt: '' };
      let status = 'not_started';
      let statusLabel = '未開始';
      if (quiz.hasPassed) {
        status = 'completed';
        statusLabel = '已完成';
      } else if (prog.completed) {
        status = 'pending_quiz';
        statusLabel = '待補測';
      } else if (quiz.attemptCount > 0) {
        status = 'in_progress';
        statusLabel = '測驗未通過';
      } else if (prog.watchedSec > 0) {
        status = 'in_progress';
        statusLabel = '觀看中';
      }

      const watchedPercent = Math.min(100, Math.round((prog.watchedSec / MENTION_CONFIG.requiredWatchSeconds) * 100));
      const lastActivityAt = getLatestTimestampString_(prog.updatedAt, quiz.latestAttemptAt);

      learners.push({
        email,
        name,
        personnelStatus,
        location,
        assignmentOrgCode: primaryAsgn.orgCode || '',
        assignmentOrgName: primaryAsgn.orgName || (orgNode ? orgNode.name : ''),
        assignmentOrgType: primaryAsgn.type || (orgNode ? orgNode.type : ''),
        assignmentOrgLevel: primaryAsgn.level || (orgNode ? orgNode.level : 0),
        assignmentTitle: primaryAsgn.title || '',
        assignmentType: '主職',
        assignments: userAssignments,
        status,
        statusLabel,
        watchedPercent,
        watchedSecondsCount: prog.watchedSec,
        watchCompleted: prog.completed,
        bestScore: quiz.bestScore,
        latestScore: quiz.latestScore,
        latestResult: quiz.latestResult,
        attemptCount: quiz.attemptCount,
        hasPassed: quiz.hasPassed,
        lastActivityAt
      });
    }
  }

  return {
    learners,
    assignments,
    orgNodes,
    orgNodeMap,
    courseTitle: detectedCourseTitle || MENTION_CONFIG.defaultCourseTitle
  };
}

/**
 * 挑選長官主管未完成收件人
 */
function selectMentionRecipients_(context, payload) {
  const recipients = [];
  const skipped = [];
  const seenEmails = new Set();

  const isInitial = payload && (
    payload.templateType === 'leadership_announcement' ||
    payload.templateType === 'leadership_announcement_summary'
  );

  (context && context.learners ? context.learners : []).forEach((learner) => {
    const email = normalizeEmail_(learner.email);
    const reasons = [];

    if (!email) reasons.push('缺少信箱');
    if (!isValidEmail_(email)) reasons.push('信箱格式不正確');
    if (seenEmails.has(email)) reasons.push('重複信箱');

    if (!hasExecutiveAdminAssignment_(learner.email, context)) {
      reasons.push('非層級1~4行政長官主管');
    }
    if (!isInitial && learner.status === 'completed') {
      reasons.push('已完成訓練');
    }

    if (payload && payload.excludeParentalLeave && String(learner.personnelStatus || '').trim() === '育嬰假') {
      reasons.push('排除育嬰假');
    }
    if (payload && payload.excludeOutsideLocation && isOutsideLocation_(learner.location)) {
      reasons.push('排除outside');
    }
    if (payload && payload.excludeEthicsCommittee && typeof isEthicsCommitteeMember_ === 'function' && isEthicsCommitteeMember_(learner, context)) {
      reasons.push('排除倫理委員會');
    }
    if (payload && payload.excludeVendor && typeof isVendorPersonnel_ === 'function' && isVendorPersonnel_(learner, context)) {
      reasons.push('排除委外廠商');
    }
    if (typeof isTranslationCenterPersonnel_ === 'function' && isTranslationCenterPersonnel_(learner, context)) {
      reasons.push('排除轉譯中心');
    }

    if (reasons.length > 0) {
      if (!reasons.includes('非層級1~4行政長官主管') && !reasons.includes('已完成訓練')) {
        skipped.push({ email: learner.email, name: learner.name, reason: reasons[0] });
      }
      return;
    }

    seenEmails.add(email);
    const hasShadow = context.shadowAllowed !== false && resolveMentionShadowEmails_(learner.email).length > 0;
    recipients.push({
      email: learner.email,
      name: learner.name,
      personnelStatus: learner.personnelStatus,
      assignmentOrgName: learner.assignmentOrgName,
      assignmentTitle: learner.assignmentTitle,
      status: learner.status,
      statusLabel: learner.statusLabel,
      watchedPercent: learner.watchedPercent,
      bestScore: learner.bestScore,
      hasShadow
    });
  });

  return { recipients, skipped };
}

/**
 * 挑選全組織各組未完成通知對象
 */
function selectMentionOrgGroupRecipients_(context, payload) {
  const isInitial = payload && payload.templateType === 'org_group_initial';
  const groupMap = new Map();
  const skippedLearners = [];
  const seenEmails = new Set();

  const targetOrgCodeSet = new Set();
  (context && context.orgNodes ? context.orgNodes : []).forEach((node) => {
    const isLevel5 = Number(node.level || 0) >= 5;
    const isPartnerUnit = String(node.type || '').trim() === '合作單位';
    if (isLevel5 || isPartnerUnit) {
      targetOrgCodeSet.add(normalizeOrgCode_(node.code));
    }
  });

  if (context && context.orgNodeMap) {
    context.orgNodeMap.forEach((node, code) => {
      const isLevel5 = Number(node.level || 0) >= 5;
      const isPartnerUnit = String(node.type || '').trim() === '合作單位';
      if (isLevel5 || isPartnerUnit) {
        targetOrgCodeSet.add(normalizeOrgCode_(code));
      }
    });
  }

  (context && context.learners ? context.learners : []).forEach((learner) => {
    const email = normalizeEmail_(learner.email);
    const reasons = [];

    if (!email) reasons.push('缺少信箱');
    if (!isValidEmail_(email)) reasons.push('信箱格式不正確');
    if (seenEmails.has(email)) reasons.push('重複信箱');
    if (hasExecutiveAdminAssignment_(learner.email, context)) reasons.push('行政高層主管排除');

    if (payload && payload.excludeParentalLeave && String(learner.personnelStatus || '').trim() === '育嬰假') reasons.push('排除育嬰假');
    if (payload && payload.excludeOutsideLocation && isOutsideLocation_(learner.location)) reasons.push('排除outside');
    if (payload && payload.excludeEthicsCommittee && typeof isEthicsCommitteeMember_ === 'function' && isEthicsCommitteeMember_(learner, context)) reasons.push('排除倫理委員會');
    if (payload && payload.excludeVendor && typeof isVendorPersonnel_ === 'function' && isVendorPersonnel_(learner, context)) reasons.push('排除委外廠商');
    if (typeof isTranslationCenterPersonnel_ === 'function' && isTranslationCenterPersonnel_(learner, context)) reasons.push('排除轉譯中心');

    const orgCode = resolveLearnerLevel5OrgCode_(learner, context, targetOrgCodeSet);
    if (!orgCode && !reasons.includes('行政高層主管排除')) reasons.push('非層級5之後組別');

    if (reasons.length > 0) {
      if (['缺少信箱', '信箱格式不正確', '重複信箱', '行政高層主管排除', '非層級5之後組別'].includes(reasons[0])) {
        skippedLearners.push({ email: learner.email, name: learner.name, reason: reasons[0] });
      }
      return;
    }

    seenEmails.add(email);
    if (!groupMap.has(orgCode)) {
      const orgNode = context && context.orgNodeMap ? context.orgNodeMap.get(orgCode) : null;
      const orgName = orgNode ? (orgNode.name || orgCode) : (learner.assignmentOrgName || orgCode);
      groupMap.set(orgCode, {
        orgCode,
        orgName,
        allMembers: [],
        toMembers: [],
        ccMembers: [],
        isSkipped: false,
        skipReason: ''
      });
    }

    const group = groupMap.get(orgCode);
    group.allMembers.push(learner);
    if (isInitial) {
      group.toMembers.push(learner);
    } else if (learner.status !== 'completed') {
      group.toMembers.push(learner);
    }
  });

  const activeGroups = [];
  const skippedGroups = [];

  groupMap.forEach((group, orgCode) => {
    // 委外廠商組別排除檢查
    if (payload && payload.excludeVendor) {
      const isVendorGroup = (code, name) => {
        const c = normalizeOrgCode_(code);
        if (c.startsWith('GRP-CO-EX-') || c.includes('EX-')) return true;
        const n = String(name || '').trim();
        return n.includes('委外') || n.includes('廠商');
      };
      if (isVendorGroup(orgCode, group.orgName)) {
        group.isSkipped = true;
        group.skipReason = '委外廠商組別排除';
        skippedGroups.push(group);
        return;
      }
    }

    const leads = resolveOrgGroupLeadRecipients_(orgCode, context, group.allMembers);
    let finalLeads = leads || [];
    finalLeads = finalLeads.filter(lead => {
      const email = normalizeEmail_(lead.email);
      const leadLearner = context.personnel?.get(email)
        || (context.learners || []).find((learner) => normalizeEmail_(learner.email) === email);
      if (leadLearner && typeof isTranslationCenterPersonnel_ === 'function' && isTranslationCenterPersonnel_(leadLearner, context)) return false;
      if (payload && payload.excludeVendor) {
        if (leadLearner && typeof isVendorPersonnel_ === 'function' && isVendorPersonnel_(leadLearner, context)) return false;
        const s = String(lead.title || '') + String(lead.name || '');
        if (s.includes('委外') || s.includes('廠商')) return false;
      }
      return true;
    });

    if (isInitial) {
      const leadEmailSet = new Set(finalLeads.map(lead => normalizeEmail_(lead.email)));
      const nonLeadMembers = group.toMembers.filter(m => !leadEmailSet.has(normalizeEmail_(m.email)));
      if (nonLeadMembers.length > 0) {
        group.toMembers = nonLeadMembers;
        group.ccMembers = finalLeads;
      } else {
        group.ccMembers = [];
      }
    } else {
      const toEmailSet = new Set((group.toMembers || []).map(m => normalizeEmail_(m.email)));
      group.ccMembers = finalLeads.filter(lead => !toEmailSet.has(normalizeEmail_(lead.email)));
    }

    group.toMembers = (group.toMembers || []).map((m) => ({
      ...m,
      hasShadow: context.shadowAllowed !== false && resolveMentionShadowEmails_(m.email).length > 0
    }));
    group.ccMembers = (group.ccMembers || []).map((lead) => ({
      ...lead,
      hasShadow: context.shadowAllowed !== false && resolveMentionShadowEmails_(lead.email).length > 0
    }));

    if (group.toMembers.length === 0) {
      group.isSkipped = true;
      group.skipReason = isInitial ? '無有效收件人' : '全組人員皆已完成';
      skippedGroups.push(group);
    } else {
      activeGroups.push(group);
    }
  });

  return {
    groups: activeGroups,
    skippedGroups,
    skippedLearners
  };
}

/**
 * 取得通知頁面初始資料
 */
function getMentionInitialData(payload) {
  try {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      return {
        success: false,
        message: '權限不足：您未被授權操作通知功能，請確認 DASHBOARD_ALLOWED_EMAILS 設定。'
      };
    }

    const selection = resolveMentionReportingCourse_(payload);
    const context = buildMentionContext_({ skipLegacyLearning: Boolean(selection.course) });
    const currentYear = new Date().getFullYear();
    const defaultDeadlineDate = `${currentYear}-08-30`;
    const courseTitle = selection.course?.metadata.title || context.courseTitle || MENTION_CONFIG.defaultCourseTitle;
    const defaultSenderName = resolveDefaultMentionSenderName_(viewerEmail, context);

    return {
      success: true,
      viewerEmail,
      defaultSenderName,
      courseId: selection.courseId,
      courses: selection.courses,
      shadowAllowed: selection.courseId === LEGACY_LEARNER_COURSE.courseId,
      courseTitle,
      defaultDeadlineDate,
      allowBackgroundPlay: isBackgroundPlayAllowed_(),
      courseUrl: mentionCourseUrl_(selection, ''),
      templates: selection.course ? Object.fromEntries([
        'leadership_announcement', 'leadership_announcement_summary', 'leadership_reminder',
        'org_group_initial', 'org_group_reminder'
      ].map((type) => [type, buildMentionCourseTemplate_(type)])) : {
        leadership_announcement: buildLeadershipAnnouncementNotificationTemplate_(courseTitle),
        leadership_announcement_summary: buildLeadershipAnnouncementSummaryTemplate_(courseTitle),
        leadership_reminder: buildLeadershipReminderGenericTemplate_(courseTitle),
        org_group_initial: buildOrgGroupInitialTemplate_(courseTitle),
        org_group_reminder: buildOrgGroupReminderTemplate_(courseTitle)
      },
      excludeDefaults: {
        excludeParentalLeave: true,
        excludeOutsideLocation: true,
        excludeEthicsCommittee: true,
        excludeVendor: true
      }
    };
  } catch (error) {
    console.error('取得初始資料失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : String(error)
    };
  }
}

/**
 * 檢查目前系統是否允許學員背景播放影片（不因視窗失焦或切換分頁暫停）
 * 讀取 Script Properties 中的 SETTING_ALLOW_BACKGROUND_PLAY
 * 預設值為 true（允許背景播放）
 * @returns {boolean}
 */
function isBackgroundPlayAllowed_() {
  try {
    if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
      const props = PropertiesService.getScriptProperties();
      if (props && props.getProperty) {
        const val = props.getProperty('SETTING_ALLOW_BACKGROUND_PLAY');
        if (val === 'false') {
          return false;
        }
      }
    }
  } catch (err) {
    console.warn('讀取 SETTING_ALLOW_BACKGROUND_PLAY 失敗，採用預設值 true:', err);
  }
  return true;
}

/**
 * 取得目前背景播放設定
 * @returns {{ success: boolean, allowBackgroundPlay: boolean }}
 */
function getBackgroundPlaySetting() {
  try {
    return {
      success: true,
      allowBackgroundPlay: isBackgroundPlayAllowed_()
    };
  } catch (err) {
    return {
      success: true,
      allowBackgroundPlay: true
    };
  }
}

/**
 * 設定學員受訓時是否允許背景播放（需具備管理員存取權限）
 * @param {boolean} allow - 是否允許背景播放
 * @returns {{ success: boolean, allowBackgroundPlay: boolean, message: string }}
 */
function setBackgroundPlaySetting(allow) {
  try {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      return {
        success: false,
        message: '權限不足：您未被授權調整系統設定，請確認 DASHBOARD_ALLOWED_EMAILS。'
      };
    }

    if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
      const props = PropertiesService.getScriptProperties();
      if (props && props.setProperty) {
        props.setProperty('SETTING_ALLOW_BACKGROUND_PLAY', allow ? 'true' : 'false');
      }
    }

    return {
      success: true,
      allowBackgroundPlay: Boolean(allow),
      message: allow ? '已切換為：允許背景播放（多工友善模式）' : '已切換為：強制失焦暫停（嚴格防弊模式）'
    };
  } catch (err) {
    console.error('setBackgroundPlaySetting 發生例外:', err);
    return {
      success: false,
      message: '儲存設定失敗：' + (err && err.message ? err.message : String(err))
    };
  }
}

/**
 * 預覽通知信件內容
 */
function previewMentionNotification(payload) {
  try {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      return {
        success: false,
        message: '權限不足：您未被授權預覽通知。'
      };
    }

    const p = payload || {};
    return buildMentionNotificationPreview_(p, viewerEmail, buildMentionNotificationContext_(p));
  } catch (error) {
    console.error('通知預覽失敗:', error);
    return { success: false, message: error?.message || String(error) };
  }
}

function buildMentionNotificationPreview_(p, viewerEmail, context) {
  const templateType = p.templateType;
  const courseTitle = context.courseTitle || MENTION_CONFIG.defaultCourseTitle;
  const deadlineDate = p.deadlineDate || `${new Date().getFullYear()}-08-30`;
  const deadlineText = formatChineseDeadlineDate_(deadlineDate);
  const courseUrl = mentionCourseUrl_(context, p.courseUrl);
  const senderName = (p.senderName && String(p.senderName).trim())
    ? String(p.senderName).trim()
    : resolveDefaultMentionSenderName_(viewerEmail, context);

  if (['leadership_reminder', 'leadership_announcement', 'leadership_announcement_summary'].includes(templateType)) {
    const selection = selectMentionRecipients_(context, p);
    const firstRecipient = selection.recipients[0] || {
      name: '長官主管',
      email: 'leader@biobank.org.tw',
      assignmentOrgName: '院長室',
      assignmentTitle: '主管',
      statusLabel: '未完成'
    };

    const isAnnouncement = templateType === 'leadership_announcement' || templateType === 'leadership_announcement_summary';
    const defaultDelivery = isAnnouncement ? 'direct' : 'individual';
    const deliveryMode = p.deliveryMode || defaultDelivery;

    let defaultTpl;
    if (context.course) {
      defaultTpl = buildMentionCourseTemplate_(templateType, deliveryMode);
    } else if (templateType === 'leadership_announcement') {
      defaultTpl = buildLeadershipAnnouncementNotificationTemplate_(courseTitle, deliveryMode === 'individual');
    } else if (templateType === 'leadership_announcement_summary') {
      defaultTpl = buildLeadershipAnnouncementSummaryTemplate_(courseTitle, deliveryMode === 'individual');
    } else {
      defaultTpl = deliveryMode === 'individual'
        ? buildLeadershipReminderIndividualTemplate_(courseTitle)
        : buildLeadershipReminderGenericTemplate_(courseTitle);
    }

    const sampleSubject = (p.subject || defaultTpl.subject)
      .replace(/\{\{課程名稱\}\}/g, courseTitle)
      .replace(/\{\{修課期限\}\}/g, deadlineText);

    let bodyTemplate = fillMentionCourseRules_(p.htmlBody || defaultTpl.htmlBody, context.course);
    if (deliveryMode === 'individual' && isAnnouncement) {
      bodyTemplate = bodyTemplate.replace(/<p>長官、主管們好：<\/p>/g, '<p>{{姓名}} 長官/主管 您好：</p>');
    }

    const sampleHtmlBody = bodyTemplate
      .replace(/\{\{姓名\}\}/g, escapeHtml_(firstRecipient.name))
      .replace(/\{\{信箱\}\}/g, escapeHtml_(firstRecipient.email))
      .replace(/\{\{單位\}\}/g, escapeHtml_(firstRecipient.assignmentOrgName || ''))
      .replace(/\{\{職稱\}\}/g, escapeHtml_(firstRecipient.assignmentTitle || ''))
      .replace(/\{\{課程名稱\}\}/g, escapeHtml_(courseTitle))
      .replace(/\{\{修課期限\}\}/g, escapeHtml_(deadlineText))
      .replace(/\{\{訓練狀態\}\}/g, escapeHtml_(firstRecipient.statusLabel || (firstRecipient.status === 'completed' ? '已完成' : '未完成')))
      .replace(/\{\{上課網址\}\}/g, courseUrl || '#');

    return {
      success: true,
      mode: 'preview',
      ...mentionNotificationScope_(context, selection.recipients),
      templateType,
      courseTitle,
      senderName,
      recipientCount: selection.recipients.length,
      skippedCount: selection.skipped.length,
      recipients: selection.recipients,
      skipped: selection.skipped,
      sampleSubject,
      sampleHtmlBody
    };
  }

  if (['org_group_reminder', 'org_group_initial'].includes(templateType)) {
    const selection = selectMentionOrgGroupRecipients_(context, p);
    const defaultTpl = context.course ? buildMentionCourseTemplate_(templateType) : templateType === 'org_group_initial'
      ? buildOrgGroupInitialTemplate_(courseTitle)
      : buildOrgGroupReminderTemplate_(courseTitle);

    const groups = selection.groups.map((group) => {
      const incompleteListHtml = templateType === 'org_group_reminder'
        ? buildOrgGroupIncompleteListHtml_(group.toMembers)
        : '';
      const groupSubject = (p.subject || defaultTpl.subject)
        .replace(/\{\{課程名稱\}\}/g, courseTitle)
        .replace(/\{\{組別名稱\}\}/g, group.orgName)
        .replace(/\{\{修課期限\}\}/g, deadlineText);

      const groupHtmlBody = (fillMentionCourseRules_(p.htmlBody || defaultTpl.htmlBody, context.course))
        .replace(/\{\{組別名稱\}\}/g, escapeHtml_(group.orgName))
        .replace(/\{\{課程名稱\}\}/g, escapeHtml_(courseTitle))
        .replace(/\{\{修課期限\}\}/g, escapeHtml_(deadlineText))
        .replace(/\{\{上課網址\}\}/g, courseUrl || '#')
        .replace(/\{\{未完成清單\}\}/g, incompleteListHtml)
        .replace(/\{\{未完成同仁清單\}\}/g, incompleteListHtml)
        .replace(/\{\{未完成名單表格\}\}/g, incompleteListHtml);

      return {
        ...group,
        subject: groupSubject,
        htmlBody: groupHtmlBody
      };
    });

    return {
      success: true,
      mode: 'preview',
      templateType,
      courseTitle,
      ...mentionNotificationScope_(context, groups.flatMap((group) => group.toMembers)),
      senderName,
      totalGroups: groups.length + selection.skippedGroups.length,
      activeGroupsCount: groups.length,
      skippedGroupsCount: selection.skippedGroups.length,
      groups,
      skippedGroups: selection.skippedGroups,
      skippedLearners: selection.skippedLearners
    };
  }

  throw new Error('不支援的範本類型: ' + templateType);
}

/**
 * 執行發送通知信件
 */
function executeMentionNotification(payload) {
  try {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      return {
        success: false,
        message: '權限不足：您未被授權發送通知。'
      };
    }

    const p = payload || {};
    const templateType = p.templateType;
    const context = buildMentionNotificationContext_(p);
    const courseTitle = context.courseTitle || MENTION_CONFIG.defaultCourseTitle;
    const deadlineDate = p.deadlineDate || `${new Date().getFullYear()}-08-30`;
    const deadlineText = formatChineseDeadlineDate_(deadlineDate);
    const courseUrl = mentionCourseUrl_(context, p.courseUrl);
    const senderName = (p.senderName && String(p.senderName).trim())
      ? String(p.senderName).trim()
      : resolveDefaultMentionSenderName_(viewerEmail, context);

    const capabilityTitle = context.course ? LEGACY_LEARNER_COURSE.title : courseTitle;
    const failures = [];
    let sentCount = 0;

    if (['leadership_reminder', 'leadership_announcement', 'leadership_announcement_summary'].includes(templateType)) {
      const selection = selectMentionRecipients_(context, p);
      const scope = mentionNotificationScope_(context, selection.recipients);
      if (context.course && !selection.recipients.length) {
        return { success: false, ...scope, message: '目前沒有符合條件的收件人。' };
      }
      const isAnnouncement = templateType === 'leadership_announcement' || templateType === 'leadership_announcement_summary';
      const defaultDelivery = isAnnouncement ? 'direct' : 'individual';
      const deliveryMode = p.deliveryMode || defaultDelivery;

      let defaultTpl;
      if (context.course) {
        defaultTpl = buildMentionCourseTemplate_(templateType, deliveryMode);
      } else if (templateType === 'leadership_announcement') {
        defaultTpl = buildLeadershipAnnouncementNotificationTemplate_(courseTitle, deliveryMode === 'individual');
      } else if (templateType === 'leadership_announcement_summary') {
        defaultTpl = buildLeadershipAnnouncementSummaryTemplate_(courseTitle, deliveryMode === 'individual');
      } else {
        defaultTpl = deliveryMode === 'individual'
          ? buildLeadershipReminderIndividualTemplate_(courseTitle)
          : buildLeadershipReminderGenericTemplate_(courseTitle);
      }

      const notificationLog = getMentionNotificationLog_();
      if (deliveryMode === 'individual') {
        selection.recipients.forEach((recipient) => {
          const subject = (p.subject || defaultTpl.subject)
            .replace(/\{\{課程名稱\}\}/g, courseTitle)
            .replace(/\{\{修課期限\}\}/g, deadlineText);

          let templateBody = fillMentionCourseRules_(p.htmlBody || defaultTpl.htmlBody, context.course);
          if (isAnnouncement) {
            templateBody = templateBody.replace(/<p>長官、主管們好：<\/p>/g, '<p>{{姓名}} 長官/主管 您好：</p>');
          }

          const baseHtmlBody = templateBody
            .replace(/\{\{姓名\}\}/g, escapeHtml_(recipient.name))
            .replace(/\{\{信箱\}\}/g, escapeHtml_(recipient.email))
            .replace(/\{\{單位\}\}/g, escapeHtml_(recipient.assignmentOrgName || ''))
            .replace(/\{\{職稱\}\}/g, escapeHtml_(recipient.assignmentTitle || ''))
            .replace(/\{\{課程名稱\}\}/g, escapeHtml_(courseTitle))
            .replace(/\{\{修課期限\}\}/g, escapeHtml_(deadlineText))
            .replace(/\{\{訓練狀態\}\}/g, escapeHtml_(recipient.statusLabel || '未完成'));

          // 1. 公務信箱發送
          const shadowEmails = context.shadowAllowed === false ? [] : resolveMentionShadowEmails_(recipient.email);
          const hasShadow = shadowEmails.length > 0;
          const targetUrl = hasShadow
            ? buildLearnerCapabilityUrl_(courseUrl, capabilityTitle, recipient.email)
            : (courseUrl || '#');

          const officialHtmlBody = baseHtmlBody.replace(/\{\{上課網址\}\}/g, targetUrl);
          try {
            if (typeof MailApp !== 'undefined' && MailApp.sendEmail) {
              MailApp.sendEmail({
                to: recipient.email,
                subject,
                htmlBody: officialHtmlBody,
                name: senderName
              });
            }
            sentCount += 1;
          } catch (err) {
            failures.push({ email: recipient.email, name: recipient.name, error: err.message });
          }

          // 2. 影子副信箱（單獨寄送專屬 HMAC Capability URL 直達連結）
          if (hasShadow) {
            const noticeBanner = buildShadowForwardingNoticeHtml_(recipient.name);
            const shadowHtmlBody = injectCapabilityUrlIntoHtmlBody_(baseHtmlBody, targetUrl, noticeBanner);

            shadowEmails.forEach((shadowEmail) => {
              try {
                if (typeof MailApp !== 'undefined' && MailApp.sendEmail) {
                  MailApp.sendEmail({
                    to: shadowEmail,
                    subject,
                    htmlBody: shadowHtmlBody,
                    name: senderName
                  });
                }
              } catch (shadowErr) {
                console.warn('長官影子信箱轉派失敗 (' + shadowEmail + '):', shadowErr);
              }
            });
          }
        });
      } else {
        // single_bcc 或 direct
        const allTo = selection.recipients.map((r) => r.email);
        const subject = (p.subject || defaultTpl.subject)
          .replace(/\{\{課程名稱\}\}/g, courseTitle)
          .replace(/\{\{修課期限\}\}/g, deadlineText);

        const templateBody = fillMentionCourseRules_(p.htmlBody || defaultTpl.htmlBody, context.course);
        const officialHtmlBody = templateBody
          .replace(/\{\{課程名稱\}\}/g, escapeHtml_(courseTitle))
          .replace(/\{\{修課期限\}\}/g, escapeHtml_(deadlineText))
          .replace(/\{\{上課網址\}\}/g, courseUrl || '#');

        try {
          if (typeof MailApp !== 'undefined' && MailApp.sendEmail) {
            if (deliveryMode === 'single_bcc') {
              MailApp.sendEmail({
                to: viewerEmail || allTo[0] || '',
                bcc: allTo.join(','),
                subject,
                htmlBody: officialHtmlBody,
                name: senderName
              });
            } else {
              MailApp.sendEmail({
                to: allTo.join(','),
                subject,
                htmlBody: officialHtmlBody,
                name: senderName
              });
            }
          }
          sentCount = selection.recipients.length;
        } catch (err) {
          failures.push({ error: err.message });
        }

        // 針對具影子信箱之長官個別派發專屬免登入連結
        selection.recipients.forEach((recipient) => {
          const shadowEmails = context.shadowAllowed === false ? [] : resolveMentionShadowEmails_(recipient.email);
          if (shadowEmails.length > 0) {
            const capabilityUrl = buildLearnerCapabilityUrl_(courseUrl, capabilityTitle, recipient.email);
            const noticeBanner = buildShadowForwardingNoticeHtml_(recipient.name);
            const baseTpl = templateBody
              .replace(/\{\{姓名\}\}/g, escapeHtml_(recipient.name))
              .replace(/\{\{信箱\}\}/g, escapeHtml_(recipient.email))
              .replace(/\{\{單位\}\}/g, escapeHtml_(recipient.assignmentOrgName || ''))
              .replace(/\{\{職稱\}\}/g, escapeHtml_(recipient.assignmentTitle || ''))
              .replace(/\{\{課程名稱\}\}/g, escapeHtml_(courseTitle))
              .replace(/\{\{修課期限\}\}/g, escapeHtml_(deadlineText))
              .replace(/\{\{訓練狀態\}\}/g, escapeHtml_(recipient.statusLabel || '未完成'));
            const shadowHtmlBody = injectCapabilityUrlIntoHtmlBody_(baseTpl, capabilityUrl, noticeBanner);

            shadowEmails.forEach((shadowEmail) => {
              try {
                if (typeof MailApp !== 'undefined' && MailApp.sendEmail) {
                  MailApp.sendEmail({
                    to: shadowEmail,
                    subject,
                    htmlBody: shadowHtmlBody,
                    name: senderName
                  });
                }
              } catch (shadowErr) {
                console.warn('長官影子信箱轉派失敗 (' + shadowEmail + '):', shadowErr);
              }
            });
          }
        });
      }

      const logStatus = appendMentionNotificationLog_({
        operatorEmail: viewerEmail,
        courseId: context.courseId,
        courseTitle,
        templateType,
        deliveryMode,
        payload: p,
        recipientCount: selection.recipients.length,
        sentCount,
        skippedCount: selection.skipped.length,
        failureCount: failures.length
      }, notificationLog);

      return {
        success: true,
        mode: 'send',
        ...logStatus,
        ...scope,
        templateType,
        sentCount,
        failureCount: failures.length,
        failures
      };
    }

    if (templateType === 'org_group_reminder' || templateType === 'org_group_initial') {
      const preview = buildMentionNotificationPreview_(p, viewerEmail, context);
      if (!preview.success) throw new Error(preview.message || '群組範本生成失敗');

      let targetGroups = preview.groups || [];
      if (p.selectedGroupCodes && Array.isArray(p.selectedGroupCodes)) {
        if (p.selectedGroupCodes.length === 0) {
          throw new Error('未選取任何要發送的組別，發送作業已取消');
        }
        const selectedSet = new Set(p.selectedGroupCodes.map((c) => String(c).trim()));
        targetGroups = targetGroups.filter((g) => selectedSet.has(String(g.orgCode).trim()));
        if (targetGroups.length === 0) {
          throw new Error('所選取的組別皆無待通知人員或不存在，沒有可發送的組別');
        }
      }

      if (context.course && !targetGroups.length) {
        return { success: false, courseId: context.courseId, unsendableCount: preview.unsendableCount,
          message: '目前沒有符合條件的組別。' };
      }

      const notificationLog = getMentionNotificationLog_();
      targetGroups.forEach((group) => {
        // 1. 公務群組信件 (嚴格排除私人 Gmail，避免個資外洩)
        const toEmails = group.toMembers.map((m) => m.email);
        const ccEmails = group.ccMembers.map((m) => m.email);

        try {
          if (typeof MailApp !== 'undefined' && MailApp.sendEmail) {
            const mailOptions = {
              to: toEmails.join(','),
              subject: group.subject,
              htmlBody: group.htmlBody,
              name: senderName
            };
            if (ccEmails.length > 0) {
              mailOptions.cc = ccEmails.join(',');
            }
            MailApp.sendEmail(mailOptions);
          }
          sentCount += 1;
        } catch (err) {
          failures.push({ orgCode: group.orgCode, orgName: group.orgName, error: err.message });
        }

        // 2. 影子信箱精準轉派 (專屬 HMAC-SHA256 直達免登入連結)
        // A) 未完課同仁專屬直達轉派
        group.toMembers.forEach((member) => {
          const shadowEmails = context.shadowAllowed === false ? [] : resolveMentionShadowEmails_(member.email);
          if (shadowEmails.length > 0) {
            const capUrl = buildLearnerCapabilityUrl_(courseUrl, capabilityTitle, member.email);
            const noticeBanner = buildShadowForwardingNoticeHtml_(member.name);
            const shadowBody = injectCapabilityUrlIntoHtmlBody_(group.htmlBody, capUrl, noticeBanner);

            shadowEmails.forEach((shadowEmail) => {
              try {
                if (typeof MailApp !== 'undefined' && MailApp.sendEmail) {
                  MailApp.sendEmail({
                    to: shadowEmail,
                    subject: group.subject,
                    htmlBody: shadowBody,
                    name: senderName
                  });
                }
              } catch (shadowErr) {
                console.warn('同仁影子信箱轉派失敗 (' + shadowEmail + '):', shadowErr);
              }
            });
          }
        });

        // B) 主管督導專屬轉派 (若組長/副組長亦有影子信箱，無論完課與否皆配發其專屬連結)
        group.ccMembers.forEach((lead) => {
          const shadowEmails = context.shadowAllowed === false ? [] : resolveMentionShadowEmails_(lead.email);
          if (shadowEmails.length > 0) {
            const capUrl = buildLearnerCapabilityUrl_(courseUrl, capabilityTitle, lead.email);
            const noticeBanner = buildShadowForwardingNoticeHtml_(lead.name + ' (組長/主管)');
            const shadowBody = injectCapabilityUrlIntoHtmlBody_(group.htmlBody, capUrl, noticeBanner);

            shadowEmails.forEach((shadowEmail) => {
              try {
                if (typeof MailApp !== 'undefined' && MailApp.sendEmail) {
                  MailApp.sendEmail({
                    to: shadowEmail,
                    subject: group.subject,
                    htmlBody: shadowBody,
                    name: senderName
                  });
                }
              } catch (shadowErr) {
                console.warn('主管影子信箱轉派失敗 (' + shadowEmail + '):', shadowErr);
              }
            });
          }
        });
      });


      const logStatus = appendMentionNotificationLog_({
        operatorEmail: viewerEmail,
        courseId: context.courseId,
        courseTitle: preview.courseTitle,
        templateType,
        deliveryMode: 'group',
        payload: p,
        groupCount: targetGroups.length,
        recipientCount: new Set(targetGroups.flatMap((group) => group.toMembers.map((member) => member.email))).size,
        sentCount,
        skippedCount: preview.skippedGroupsCount,
        failureCount: failures.length
      }, notificationLog);

      const isAllFailed = targetGroups.length > 0 && sentCount === 0;
      return {
        success: !isAllFailed,
        mode: 'send',
        ...logStatus,
        ...mentionNotificationScope_(context, targetGroups.flatMap((group) => group.toMembers)),
        templateType,
        sentGroupsCount: sentCount,
        failureCount: failures.length,
        failures,
        message: isAllFailed
          ? `發送失敗：所選 ${targetGroups.length} 個組別皆未能成功寄出信件。${failures[0] ? failures[0].error : ''}`
          : (failures.length > 0 ? `部分發送成功：成功 ${sentCount} 組，失敗 ${failures.length} 組。` : '全數發送成功')
      };
    }

    throw new Error('不支援的範本類型: ' + templateType);
  } catch (error) {
    console.error('執行發送通知失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : String(error)
    };
  }
}

/**
 * 寫入通知紀錄至試算表
 */
const MENTION_NOTIFICATION_LOG_HEADERS = ['時間戳記', '操作者', '課程名稱', '範本類型', '寄送方式',
  '篩選條件', '收件人數/組數', '成功發送數', '失敗數'];
const DASHBOARD_NOTIFICATION_LOG_HEADERS = ['時間戳記', '操作者信箱', '課程名稱', '範本類型', '寄送方式',
  '組織類型', '層級', '組別代碼', '包含下層', '狀態篩選', '人員狀態篩選', '主旨', '收件人數', '成功數', '略過數'];

// Keep this append-only layout compatible with both Apps Script projects.
function prepareCourseNotificationLog_(spreadsheet, name, preferred) {
  const sheet = spreadsheet.getSheetByName(name) || spreadsheet.insertSheet(name);
  const rowCount = sheet.getLastRow?.();
  let headers = preferred;
  if (rowCount > 0) {
    const stored = sheet.getLastColumn
      ? sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0]
      : sheet.getDataRange().getDisplayValues()[0];
    headers = stored.map((value) => String(value || '').trim());
    const supported = [MENTION_NOTIFICATION_LOG_HEADERS, DASHBOARD_NOTIFICATION_LOG_HEADERS]
      .some((known) => known.every((header, index) => headers[index] === header));
    if (!supported) throw new Error('無法辨識通知紀錄表頭。');
  }

  const additions = ['課程ID', '失敗數', '略過數'].filter((header) => !headers.includes(header));
  const extended = headers.concat(additions);
  if (rowCount === 0) sheet.appendRow(extended);
  else if (additions.length && sheet.getRange) {
    sheet.getRange(1, headers.length + 1, 1, additions.length).setValues([additions]);
  }
  return { sheet, headers: extended };
}

function appendCourseNotificationRecord_(log, values) {
  log.sheet.appendRow(log.headers.map((header) => {
    const value = values[header] ?? '';
    return typeof value === 'string' && value.startsWith('=') ? "'" + value : value;
  }));
  SpreadsheetApp.flush?.();
}

function getMentionNotificationLog_() {
  if (typeof SpreadsheetApp === 'undefined') return null;
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet?.() || getMasterSpreadsheet_();
  return spreadsheet
    ? prepareCourseNotificationLog_(spreadsheet, MENTION_CONFIG.notificationLogSheetName, MENTION_NOTIFICATION_LOG_HEADERS)
    : null;
}

function appendMentionNotificationLog_(entry, log) {
  if (!log) return {};
  try {

    const exclusions = [];
    if (entry.payload && entry.payload.excludeParentalLeave) exclusions.push('排除育嬰假');
    if (entry.payload && entry.payload.excludeOutsideLocation) exclusions.push('排除outside');
    if (entry.payload && entry.payload.excludeEthicsCommittee) exclusions.push('排除倫理委員會');
    if (entry.payload && entry.payload.excludeVendor) exclusions.push('排除委外廠商');
    const filterSummary = exclusions.length > 0 ? exclusions.join('、') : '無排除';

    const timestamp = (typeof Utilities !== 'undefined' && Utilities.formatDate)
      ? Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm:ss')
      : new Date().toISOString();

    appendCourseNotificationRecord_(log, {
      時間戳記: timestamp,
      操作者: entry.operatorEmail || '',
      操作者信箱: entry.operatorEmail || '',
      課程ID: entry.courseId || LEGACY_LEARNER_COURSE.courseId,
      課程名稱: entry.courseTitle || '',
      範本類型: entry.templateType || '',
      寄送方式: entry.deliveryMode || '',
      篩選條件: filterSummary,
      人員狀態篩選: filterSummary,
      主旨: entry.payload?.subject || '',
      '收件人數/組數': Number(entry.groupCount ?? entry.recipientCount ?? 0),
      收件人數: Number(entry.recipientCount || 0),
      成功發送數: Number(entry.sentCount || 0),
      成功數: Number(entry.sentCount || 0),
      失敗數: Number(entry.failureCount || 0),
      略過數: Number(entry.skippedCount || 0)
    });

    return {};
  } catch (err) {
    console.error('寫入通知紀錄失敗:', err);
    return { notificationLogError: err.message || String(err) };
  }
}

/**
 * 手動授權觸發函式 (僅供管理員在 Apps Script 線上編輯器手動執行一次以取得 MailApp 權限)
 * 執行時會觸發 Google OAuth 授權流程，包含 https://www.googleapis.com/auth/script.send_mail 權限。
 * 授權完畢後即可正常透過 Web App 發送通知信。
 *
 * @returns {number} 當前帳號今日剩餘寄信配額
 */
function authorizeMailAppScope() {
  const remainingQuota = MailApp.getRemainingDailyQuota();
  Logger.log('MailApp 授權成功！剩餘每日寄信額度: ' + remainingQuota);
  return remainingQuota;
}

/**
 * 手動觸發 Drive 唯讀授權，並確認教育訓練匯入範本可由部署帳號讀取。
 *
 * Web App 的 RPC 無法替管理員開啟 OAuth 同意畫面，因此新增 Drive scope 或更換
 * 部署帳號後，應由管理員在 Apps Script 編輯器手動執行一次此函式。
 *
 * @returns {{success: boolean, fileName: string, message: string}} 授權與範本讀取結果
 * @throws {Error} 未設定範本檔案 ID，或部署帳號無法讀取該檔案時拋出
 */
function authorizeDriveAppScope() {
  const propertyKey = MENTION_CONFIG.trainingImportTemplatePropertyKey;
  const scriptProperties = PropertiesService.getScriptProperties();
  const templateFileId = String(scriptProperties.getProperty(propertyKey) || '').trim();

  if (!templateFileId) {
    throw new Error('缺少 Script Property：' + propertyKey + '。請先設定範本 Drive 檔案 ID。');
  }

  const templateFile = DriveApp.getFileById(templateFileId);
  const fileName = String(templateFile.getName() || '').trim();
  const message = 'Drive 唯讀權限已授權，且可讀取教育訓練匯入範本：' + fileName;
  Logger.log(message);

  return {
    success: true,
    fileName,
    message
  };
}

/**
 * 查詢與診斷特定長官主管之職務、單位與信件解析樣態 (供 Console 與後端除錯使用)
 * 穿透受訓狀態過濾 (即使長官已及格完課亦能調閱)，展示主職、所有兼職、行政資格與信件渲染預覽。
 *
 * @param {string} email - 長官公務信箱
 * @param {Object} [options] - 可選設定 (供單元測試傳入 context/viewerEmail)
 * @returns {Object}
 */
function debugGetLeaderProfile(email, options) {
  try {
    const opts = options || {};
    const viewerEmail = opts.viewerEmail || getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      return {
        success: false,
        message: '權限不足：您未被授權執行長官資料診斷。'
      };
    }

    const targetEmail = normalizeEmail_(email);
    if (!targetEmail || !isValidEmail_(targetEmail)) {
      return {
        success: false,
        message: '請提供有效的長官公務信箱。'
      };
    }

    const context = (opts.context) || buildMentionContext_();
    const learner = (context.learners || []).find((l) => normalizeEmail_(l.email) === targetEmail);

    if (!learner) {
      const hasAssignment = (context.assignments || []).some((a) => normalizeEmail_(a.email) === targetEmail);
      return {
        success: false,
        message: hasAssignment
          ? `信箱 [${targetEmail}] 雖有職務配置，但未在「人員主檔」中或已被標記為「離職」。`
          : `在人員名單中查無此信箱 [${targetEmail}]。`
      };
    }

    const isExecutiveAdmin = hasExecutiveAdminAssignment_(targetEmail, context);
    const shadowEmails = resolveMentionShadowEmails_(targetEmail);
    const hasShadow = shadowEmails.length > 0;

    const courseTitle = context.courseTitle || MENTION_CONFIG.defaultCourseTitle;
    const currentYear = new Date().getFullYear();
    const deadlineDate = `${currentYear}-08-30`;
    const deadlineText = formatChineseDeadlineDate_(deadlineDate);
    const courseUrl = resolveBaseCourseUrl_('');

    // 渲染個人化長官信件範本
    const defaultIndTpl = buildLeadershipReminderIndividualTemplate_(courseTitle);
    const renderedSubject = defaultIndTpl.subject
      .replace(/\{\{課程名稱\}\}/g, courseTitle)
      .replace(/\{\{修課期限\}\}/g, deadlineText);

    const baseHtmlBody = defaultIndTpl.htmlBody
      .replace(/\{\{姓名\}\}/g, escapeHtml_(learner.name))
      .replace(/\{\{信箱\}\}/g, escapeHtml_(learner.email))
      .replace(/\{\{單位\}\}/g, escapeHtml_(learner.assignmentOrgName || ''))
      .replace(/\{\{職稱\}\}/g, escapeHtml_(learner.assignmentTitle || ''))
      .replace(/\{\{課程名稱\}\}/g, escapeHtml_(courseTitle))
      .replace(/\{\{修課期限\}\}/g, escapeHtml_(deadlineText))
      .replace(/\{\{訓練狀態\}\}/g, escapeHtml_(learner.statusLabel || '未完成'))
      .replace(/\{\{上課網址\}\}/g, courseUrl || '#');

    let shadowCapabilityUrl = '';
    let shadowHtmlBody = '';
    if (hasShadow) {
      shadowCapabilityUrl = buildLearnerCapabilityUrl_(courseUrl, courseTitle, targetEmail);
      const noticeBanner = buildShadowForwardingNoticeHtml_(learner.name);
      shadowHtmlBody = injectCapabilityUrlIntoHtmlBody_(baseHtmlBody, shadowCapabilityUrl, noticeBanner);
    }

    return {
      success: true,
      viewerEmail,
      targetEmail,
      learner: {
        name: learner.name,
        email: learner.email,
        personnelStatus: learner.personnelStatus || '在勤',
        location: learner.location || '',
        status: learner.status || 'not_started',
        statusLabel: learner.statusLabel || '未完成',
        watchedPercent: Number(learner.watchedPercent || 0),
        bestScore: Number(learner.bestScore || 0),
        isExecutiveAdmin,
        primaryAssignment: {
          orgCode: learner.assignmentOrgCode || '',
          orgName: learner.assignmentOrgName || '',
          title: learner.assignmentTitle || '',
          type: learner.assignmentOrgType || '',
          level: Number(learner.assignmentOrgLevel || 0)
        },
        allAssignments: (learner.assignments || []).map((asgn) => ({
          orgCode: asgn.orgCode || '',
          orgName: asgn.orgName || (asgn.name || ''),
          title: asgn.title || '',
          type: asgn.type || '',
          level: Number(asgn.level || 0)
        })),
        hasShadow,
        shadowEmails
      },
      preview: {
        courseTitle,
        deadlineDate,
        deadlineText,
        subject: renderedSubject,
        htmlBody: baseHtmlBody,
        shadowCapabilityUrl,
        shadowHtmlBody
      }
    };
  } catch (error) {
    console.error('長官資料診斷失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : String(error)
    };
  }
}

/**
 * 取得教育訓練統計報告匯出資料 (移植自 dashboard)
 */
function getTrainingReportExportData(payload) {
  try {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      return {
        success: false,
        message: '權限不足：您未被授權匯出教育訓練報告。'
      };
    }

    const p = payload || {};
    const context = buildMentionCourseContext_(p);
    const courseTitle = context.courseTitle || MENTION_CONFIG.defaultCourseTitle;

    const excludeParentalLeave = p.excludeParentalLeave !== false;
    const excludeOutsideLocation = p.excludeOutsideLocation !== false;
    const excludeEthicsCommittee = p.excludeEthicsCommittee !== false;
    const excludeVendor = p.excludeVendor !== false;

    const filteredLearners = (context.learners || []).filter((learner) => {
      if (context.course) return true;
      if (excludeParentalLeave && String(learner.personnelStatus || '').trim() === '育嬰假') {
        return false;
      }
      if (excludeOutsideLocation && isOutsideLocation_(learner.location)) {
        return false;
      }
      if (excludeEthicsCommittee && typeof isEthicsCommitteeMember_ === 'function' && isEthicsCommitteeMember_(learner, context)) {
        return false;
      }
      if (excludeVendor && typeof isVendorPersonnel_ === 'function' && isVendorPersonnel_(learner, context)) {
        return false;
      }
      if (typeof isTranslationCenterPersonnel_ === 'function' && isTranslationCenterPersonnel_(learner, context)) {
        return false;
      }
      return true;
    });

    const countedLearners = context.course ? filteredLearners.filter((learner) => learner.required) : filteredLearners;
    const total = countedLearners.length;
    let completed = 0;
    let pendingQuiz = 0;
    let inProgress = 0;
    let notStarted = 0;
    let recentActive = 0;
    const nowMs = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

    const unitMap = new Map();

    countedLearners.forEach((learner) => {
      if (learner.status === 'completed') completed += 1;
      else if (learner.status === 'pending_quiz') pendingQuiz += 1;
      else if (learner.status === 'in_progress') inProgress += 1;
      else notStarted += 1;

      if (learner.lastActivityAt) {
        const actMs = parseDashboardTimestampMs_(learner.lastActivityAt);
        if (actMs > 0 && (nowMs - actMs) <= sevenDaysMs) {
          recentActive += 1;
        }
      }

      const unitName = learner.assignmentOrgName || '未設定單位';
      if (!unitMap.has(unitName)) {
        unitMap.set(unitName, { unitName, total: 0, completed: 0 });
      }
      const u = unitMap.get(unitName);
      u.total += 1;
      if (learner.status === 'completed') u.completed += 1;
    });

    const completionRate = total > 0 ? Math.round((completed / total) * 1000) / 10 : context.course ? null : 0;
    const kpis = {
      total,
      completed,
      pendingQuiz,
      inProgress,
      notStarted,
      recentActive,
      completionRate,
      ...(context.course ? { optionalCompleted: filteredLearners.length - countedLearners.length } : {})
    };

    const unitSummary = Array.from(unitMap.values()).map((u) => {
      const uTotal = u.total;
      const uCompleted = u.completed;
      const uIncomplete = Math.max(0, uTotal - uCompleted);
      const uRate = uTotal > 0 ? Math.round((uCompleted / uTotal) * 1000) / 10 : 0;
      return {
        unitName: u.unitName,
        total: uTotal,
        completed: uCompleted,
        incomplete: uIncomplete,
        completionRate: uRate
      };
    }).sort((a, b) => b.total - a.total || a.unitName.localeCompare(b.unitName, 'zh-Hant'));

    const filtersSummary = [
      ['排除育嬰假', excludeParentalLeave ? '是' : '否'],
      ['排除 outside', excludeOutsideLocation ? '是' : '否'],
      ['排除倫理委員會', excludeEthicsCommittee ? '是' : '否'],
      ['排除委外廠商', excludeVendor ? '是' : '否'],
      ['排除轉譯中心', '是（自動排除）']
    ];

    const d = new Date();
    const YYYY = d.getFullYear();
    const MM = String(d.getMonth() + 1).padStart(2, '0');
    const DD = String(d.getDate()).padStart(2, '0');
    const HH = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const exportTime = `${YYYY}-${MM}-${DD} ${HH}:${mm}:${ss}`;

    return {
      success: true,
      courseId: context.courseId,
      courseTitle,
      ...(context.course ? { publishedCourse: true, requiredWatchSeconds: context.requiredWatchSeconds } : {}),
      viewerEmail,
      operatorEmail: viewerEmail,
      exportTime,
      kpis,
      unitSummary,
      filtersSummary: context.course ? [['統計依據', '現行必修名單']] : filtersSummary,
      learners: filteredLearners
    };
  } catch (error) {
    console.error('取得匯出資料失敗:', error);
    return {
      success: false,
      message: error && error.message ? error.message : String(error)
    };
  }
}

const TRAINING_IMPORT_HEADERS = [
  'course_title', 'category_id', 'category_title', 'name', 'instName',
  'certified_hour', 'certified_date', 'year', 'sso', 'tel', 'title',
  'mail', 'typez', 'certNo'
];

const TRAINING_IMPORT_LOG_HEADERS = [
  '批次ID', '唯一鍵', '課程名稱', '姓名', '使用者信箱', '完成日期',
  '收件人信箱', '附件檔名', '狀態', '操作者', '建立時間', '寄送時間',
  '最後更新時間', '錯誤訊息'
];

const TRAINING_IMPORT_XLSX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const TRAINING_IMPORT_ZIP_MIME_TYPE = 'application/zip';

function extractTrainingImportGivenName_(fullName) {
  const compact = String(fullName || '').replace(/\s+/g, '');
  if (!/^[\u3400-\u9fff]{2,}$/.test(compact)) {
    throw new Error('無法解析中文姓名：姓名至少需要兩個中文字');
  }
  return compact.slice(1);
}

function buildTrainingImportUniqueKey_(courseTitle, email) {
  return String(courseTitle || '').trim() + '\n' + normalizeEmail_(email);
}

/**
 * 將試算表 Date 或舊版文字時間明確視為台北時間，避免執行環境語系改變完訓日期。
 *
 * @param {*} value - getValues() 的 Date 或舊版顯示文字
 * @returns {number} Unix milliseconds；無法解析時為 0
 */
function parseTrainingImportTaipeiTimestampMs_(value) {
  if (value instanceof Date || Object.prototype.toString.call(value) === '[object Date]') {
    const dateTime = value.getTime();
    return Number.isNaN(dateTime) ? 0 : dateTime;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  const raw = String(value === null || value === undefined ? '' : value)
    .replace(/\u00a0/g, ' ')
    .trim();
  if (!raw) return 0;

  const normalized = raw
    .replace(/年/g, '/')
    .replace(/月/g, '/')
    .replace(/日/g, ' ')
    .replace(/時/g, ':')
    .replace(/分/g, ':')
    .replace(/秒/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const match = normalized.match(
    /^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})(?:[ T]+(?:(上午|下午|A\.?M\.?|P\.?M\.?)\s*)?(\d{1,2})(?::(\d{1,2}))?(?::(\d{1,2})(?:\.(\d{1,3}))?)?(?:\s*(上午|下午|A\.?M\.?|P\.?M\.?))?)?$/i
  );
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const prefixMeridiem = String(match[4] || '').replace(/\./g, '').toUpperCase();
    const suffixMeridiem = String(match[9] || '').replace(/\./g, '').toUpperCase();
    if (prefixMeridiem && suffixMeridiem && prefixMeridiem !== suffixMeridiem) return 0;
    const meridiem = prefixMeridiem || suffixMeridiem;
    let hour = Number(match[5] || 0);
    const minute = Number(match[6] || 0);
    const second = Number(match[7] || 0);
    const millisecond = Number(String(match[8] || '').padEnd(3, '0'));
    if (meridiem && (hour < 1 || hour > 12)) return 0;
    if ((meridiem === '上午' || meridiem === 'AM') && hour === 12) hour = 0;
    if ((meridiem === '下午' || meridiem === 'PM') && hour < 12) hour += 12;

    const localParts = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
    const valid = month >= 1 && month <= 12
      && day >= 1 && day <= 31
      && hour >= 0 && hour <= 23
      && minute >= 0 && minute <= 59
      && second >= 0 && second <= 59
      && localParts.getUTCFullYear() === year
      && localParts.getUTCMonth() === month - 1
      && localParts.getUTCDate() === day;
    if (!valid) return 0;
    return Date.UTC(year, month - 1, day, hour - 8, minute, second, millisecond);
  }

  if (/[zZ]$|[+\-]\d{2}:?\d{2}$/.test(normalized)) {
    const explicitZoneDate = new Date(normalized);
    const explicitZoneTime = explicitZoneDate.getTime();
    return Number.isNaN(explicitZoneTime) ? 0 : explicitZoneTime;
  }
  return 0;
}

function buildTrainingImportCourseOptions_(trainingRows, progressRows) {
  const quizCourses = new Map();
  const progressCourses = new Map();

  const addCourseRecord = (map, courseTitle, timestamp) => {
    const title = String(courseTitle || '').trim();
    if (!title) return;
    const activityAtMs = parseTrainingImportTaipeiTimestampMs_(timestamp);
    if (!map.has(title)) {
      map.set(title, { count: 0, latestActivityAtMs: 0, latestActivityAt: '' });
    }
    const item = map.get(title);
    item.count += 1;
    if (activityAtMs > item.latestActivityAtMs) {
      item.latestActivityAtMs = activityAtMs;
      item.latestActivityAt = String(timestamp || '').trim();
    }
  };

  (Array.isArray(trainingRows) ? trainingRows.slice(1) : []).forEach((row) => {
    addCourseRecord(quizCourses, row && row[3], row && row[0]);
  });
  (Array.isArray(progressRows) ? progressRows.slice(1) : []).forEach((row) => {
    addCourseRecord(progressCourses, row && row[1], row && row[6]);
  });

  return Array.from(quizCourses.keys())
    .filter((courseTitle) => progressCourses.has(courseTitle))
    .map((courseTitle) => {
      const quiz = quizCourses.get(courseTitle);
      const progress = progressCourses.get(courseTitle);
      const latestActivityAtMs = Math.max(quiz.latestActivityAtMs, progress.latestActivityAtMs);
      return {
        courseTitle,
        latestActivityAt: quiz.latestActivityAtMs >= progress.latestActivityAtMs
          ? quiz.latestActivityAt
          : progress.latestActivityAt,
        quizRecordCount: quiz.count,
        progressRecordCount: progress.count,
        latestActivityAtMs
      };
    })
    .sort((left, right) => right.latestActivityAtMs - left.latestActivityAtMs || left.courseTitle.localeCompare(right.courseTitle, 'zh-Hant'))
    .map((item) => ({
      courseTitle: item.courseTitle,
      latestActivityAt: item.latestActivityAt,
      quizRecordCount: item.quizRecordCount,
      progressRecordCount: item.progressRecordCount
    }));
}

function formatTrainingImportTaipeiDate_(value) {
  const date = value instanceof Date ? value : new Date(Number(value));
  if (Number.isNaN(date.getTime())) return '';
  if (typeof Utilities !== 'undefined' && Utilities && typeof Utilities.formatDate === 'function') {
    return Utilities.formatDate(date, 'Asia/Taipei', 'yyyy-MM-dd');
  }
  const taipei = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = taipei.getUTCFullYear();
  const month = String(taipei.getUTCMonth() + 1).padStart(2, '0');
  const day = String(taipei.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatTrainingImportTaipeiChineseDate_(value) {
  const dateStr = formatTrainingImportTaipeiDate_(value);
  if (!dateStr) return '';
  const parts = dateStr.split('-');
  return `${parts[0]}年${Number(parts[1])}月${Number(parts[2])}日`;
}

function getTrainingImportPersonnelByEmail_(personnelRows) {
  const personnelByEmail = new Map();
  (Array.isArray(personnelRows) ? personnelRows.slice(1) : []).forEach((row) => {
    const email = normalizeEmail_(row && row[0]);
    if (!email || personnelByEmail.has(email)) return;
    personnelByEmail.set(email, {
      email,
      name: String(row[1] || '').trim(),
      personnelStatus: String(row[2] || '').trim(),
      location: String(row[7] || '').trim()
    });
  });
  return personnelByEmail;
}

function buildTrainingImportDataset_(input) {
  const source = input || {};
  const rawCourseTitle = String(source.courseTitle || '').trim();
  const context = source.context || {};
  const errors = [];
  const personnelByEmail = getTrainingImportPersonnelByEmail_(source.personnelRows);
  const learnersByEmail = new Map();
  (Array.isArray(context.learners) ? context.learners : []).forEach((learner) => {
    const email = normalizeEmail_(learner && learner.email);
    if (email && !learnersByEmail.has(email)) learnersByEmail.set(email, learner);
  });

  const qualificationByEmail = new Map();
  const ensureQualification = (email) => {
    if (!qualificationByEmail.has(email)) {
      qualificationByEmail.set(email, {
        email,
        quizPassed: false,
        quizPassedAtMs: 0,
        watchQualified: false,
        watchQualifiedAtMs: 0
      });
    }
    return qualificationByEmail.get(email);
  };

  (Array.isArray(source.trainingRows) ? source.trainingRows.slice(1) : []).forEach((row) => {
    const email = normalizeEmail_(row && row[2]);
    const courseTitle = String(row && row[3] || '').trim();
    if (!email || courseTitle !== rawCourseTitle) return;
    const score = Number(row[4] || 0);
    const result = String(row[5] || '').trim();
    const passed = result === '通過' || score >= MENTION_CONFIG.passingScore;
    if (!passed) return;
    const record = ensureQualification(email);
    record.quizPassed = true;
    const passedAtMs = parseTrainingImportTaipeiTimestampMs_(row[0]);
    if (passedAtMs > 0 && (!record.quizPassedAtMs || passedAtMs < record.quizPassedAtMs)) {
      record.quizPassedAtMs = passedAtMs;
    }
  });

  (Array.isArray(source.progressRows) ? source.progressRows.slice(1) : []).forEach((row) => {
    const email = normalizeEmail_(row && row[0]);
    const courseTitle = String(row && row[1] || '').trim();
    if (!email || courseTitle !== rawCourseTitle) return;
    const watchedSeconds = Number(row[4] || 0);
    const watched = watchedSeconds >= MENTION_CONFIG.requiredWatchSeconds;
    if (!watched) return;
    const record = ensureQualification(email);
    record.watchQualified = true;
    const qualifiedAtMs = parseTrainingImportTaipeiTimestampMs_(row[6]);
    if (qualifiedAtMs > 0 && (!record.watchQualifiedAtMs || qualifiedAtMs < record.watchQualifiedAtMs)) {
      record.watchQualifiedAtMs = qualifiedAtMs;
    }
  });

  const logStatusesByKey = new Map();
  (Array.isArray(source.logRows) ? source.logRows.slice(1) : []).forEach((row) => {
    const key = String(row && row[1] || '').trim();
    const status = String(row && row[8] || '').trim();
    if (!key || !status) return;
    if (!logStatusesByKey.has(key)) logStatusesByKey.set(key, new Set());
    logStatusesByKey.get(key).add(status);
  });

  const importCourseTitle = rawCourseTitle.startsWith('【資安通識】')
    ? rawCourseTitle
    : '【資安通識】' + rawCourseTitle;
  const pendingLearners = [];
  const alreadySent = [];
  const preparing = [];
  const retryableFailures = [];
  const now = source.now instanceof Date ? source.now : new Date();
  const attachmentDate = formatTrainingImportTaipeiDate_(now);
  const attachmentName = 'importtemplate_v' + attachmentDate.replace(/-/g, '') + '.xlsx';

  qualificationByEmail.forEach((qualification, email) => {
    if (!qualification.quizPassed || !qualification.watchQualified) return;
    const personnel = personnelByEmail.get(email);
    if (!personnel) {
      errors.push({ email, message: '人員主檔查無此信箱' });
      return;
    }

    const contextLearner = learnersByEmail.get(email) || {};
    const learner = Object.assign({}, contextLearner, {
      email,
      name: personnel.name,
      personnelStatus: String(contextLearner.personnelStatus || personnel.personnelStatus || '').trim(),
      location: String(contextLearner.location || personnel.location || '').trim(),
      assignments: contextLearner.assignments || []
    });
    if (personnel.personnelStatus === '離職' || learner.personnelStatus === '離職') return;
    const personnelStatusLearner = Object.assign({}, learner, {
      personnelStatus: personnel.personnelStatus,
      location: personnel.location
    });
    if (isVendorPersonnel_(learner, context) || isVendorPersonnel_(personnelStatusLearner, context)) return;

    if (!qualification.quizPassedAtMs || !qualification.watchQualifiedAtMs) {
      errors.push({ email, name: personnel.name, message: '完訓時間格式錯誤' });
      return;
    }
    const completedAtMs = Math.max(qualification.quizPassedAtMs, qualification.watchQualifiedAtMs);
    const completionDate = formatTrainingImportTaipeiDate_(completedAtMs);
    const sso = email.split('@')[0];
    const validationErrors = [];
    if (!personnel.name) validationErrors.push('缺少中文姓名');
    if (!isValidEmail_(email)) validationErrors.push('信箱格式錯誤');
    if (!sso) validationErrors.push('缺少 SSO');
    if (!completionDate) validationErrors.push('完成日期格式錯誤');
    if (validationErrors.length > 0) {
      errors.push({ email, name: personnel.name, message: validationErrors.join('、') });
      return;
    }

    const learnerRecord = {
      email,
      name: personnel.name,
      completedAtMs,
      completionDate,
      uniqueKey: buildTrainingImportUniqueKey_(rawCourseTitle, email),
      row: [
        importCourseTitle,
        522,
        '資通安全(通識)',
        personnel.name,
        '生醫轉譯研究中心',
        3,
        completionDate,
        Number(completionDate.slice(0, 4)),
        sso,
        '',
        '臺灣人體生物資料庫研究人員',
        email,
        '本院自辦課程',
        ''
      ]
    };
    const statuses = logStatusesByKey.get(learnerRecord.uniqueKey) || new Set();
    if (statuses.has('已寄出')) {
      alreadySent.push(learnerRecord);
      return;
    }
    if (statuses.has('準備寄送')) {
      preparing.push(learnerRecord);
      return;
    }
    pendingLearners.push(learnerRecord);
    if (statuses.has('寄送失敗')) retryableFailures.push(learnerRecord);
  });

  pendingLearners.sort((left, right) => left.email.localeCompare(right.email));
  alreadySent.sort((left, right) => left.email.localeCompare(right.email));
  preparing.sort((left, right) => left.email.localeCompare(right.email));
  retryableFailures.sort((left, right) => left.email.localeCompare(right.email));

  const resolveGivenName = (email, label) => {
    const normalizedEmail = normalizeEmail_(email);
    const personnel = personnelByEmail.get(normalizedEmail);
    if (!isValidEmail_(normalizedEmail)) {
      errors.push({ email: normalizedEmail, message: label + '信箱格式錯誤' });
      return '';
    }
    if (!personnel) {
      errors.push({ email: normalizedEmail, message: label + '不在員工主檔中' });
      return '';
    }
    try {
      return extractTrainingImportGivenName_(personnel.name);
    } catch (error) {
      errors.push({ email: normalizedEmail, message: label + (error && error.message ? error.message : String(error)) });
      return '';
    }
  };

  const recipientGivenName = resolveGivenName(source.recipientEmail, '收件人');
  const senderGivenName = resolveGivenName(source.viewerEmail, '寄件人');
  const dateText = formatTrainingImportTaipeiChineseDate_(now);
  const subject = `【教育訓練資料匯入】${rawCourseTitle}完訓名單（${dateText}）`;
  const textBody = [
    `${recipientGivenName}您好：`,
    '',
    `附件為截至 ${dateText} 新增完成「${rawCourseTitle}」之教育訓練資料，共 ${pendingLearners.length} 筆。名單均已符合影片觀看達標及測驗通過條件，並依全院時數管理系統匯入範本產製，請協助匯入相關系統。`,
    '',
    `附件：${attachmentName}`,
    '感謝',
    '',
    `${senderGivenName} 敬上`
  ].join('\n');
  const htmlBody = [
    `<p>${escapeHtml_(recipientGivenName)}您好：</p>`,
    `<p>附件為截至 ${escapeHtml_(dateText)} 新增完成「${escapeHtml_(rawCourseTitle)}」之教育訓練資料，共 ${pendingLearners.length} 筆。名單均已符合影片觀看達標及測驗通過條件，並依全院時數管理系統匯入範本產製，請協助匯入相關系統。</p>`,
    `<p>附件：${escapeHtml_(attachmentName)}<br>感謝</p>`,
    `<p>${escapeHtml_(senderGivenName)} 敬上</p>`
  ].join('');

  return {
    courseTitle: rawCourseTitle,
    importCourseTitle,
    rows: pendingLearners.map((learner) => learner.row),
    pendingLearners,
    alreadySent,
    preparing,
    retryableFailures,
    errors,
    recipientGivenName,
    senderGivenName,
    attachmentName,
    subject,
    htmlBody,
    textBody
  };
}

const TRAINING_IMPORT_TEMPLATE_SHEET_NAMES = [
  '表1-匯入資料填寫區',
  '表2-此為範例說明(勿在此頁輸入資料)',
  '表3-對應清單(參考用)'
];

// 圖形、註解與 metadata 並非匯入資料契約；存在時會原樣保留，
// 並由關聯完整性檢查確認它們沒有形成斷裂引用。
const TRAINING_IMPORT_TEMPLATE_REQUIRED_PART_NAMES = [
  'xl/worksheets/sheet1.xml',
  'xl/worksheets/sheet2.xml',
  'xl/worksheets/sheet3.xml',
  'xl/sharedStrings.xml',
  'xl/styles.xml',
  'xl/workbook.xml',
  'xl/_rels/workbook.xml.rels',
  '_rels/.rels',
  '[Content_Types].xml'
];

const TRAINING_IMPORT_WORKSHEET_RELATIONSHIP_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet';

const TRAINING_IMPORT_TEMPLATE_MAX_ROWS = 999;
const TRAINING_IMPORT_NUMERIC_COLUMN_INDEXES = new Set([1, 5, 7]);

function escapeTrainingImportXml_(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeTrainingImportXml_(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(parseInt(decimal, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function buildTrainingImportCellPayload_(value, isNumeric) {
  if (value === '') return '';
  if (isNumeric) return '<v>' + Number(value) + '</v>';
  return '<is><t xml:space="preserve">' + escapeTrainingImportXml_(value) + '</t></is>';
}

function validateTrainingImportRows_(rows) {
  if (!Array.isArray(rows)) throw new Error('教育訓練匯入資料必須為陣列');
  if (rows.length > TRAINING_IMPORT_TEMPLATE_MAX_ROWS) {
    throw new Error('教育訓練匯入範本最多可寫入 999 筆資料');
  }
  rows.forEach((row, index) => {
    if (!Array.isArray(row) || row.length !== TRAINING_IMPORT_HEADERS.length) {
      throw new Error('教育訓練匯入資料第 ' + (index + 1) + ' 筆必須包含 14 個欄位');
    }
  });
}

function getTrainingImportColumnName_(columnIndex) {
  return String.fromCharCode(65 + columnIndex);
}

function getTrainingImportColumnIndex_(columnName) {
  const label = String(columnName || '');
  if (!/^[A-Z]+$/.test(label)) return -1;
  let oneBasedIndex = 0;
  for (let index = 0; index < label.length; index += 1) {
    oneBasedIndex = oneBasedIndex * 26 + label.charCodeAt(index) - 64;
  }
  return oneBasedIndex - 1;
}

function updateTrainingImportCellAttributes_(attributes, isNumeric) {
  const withoutType = attributes.replace(/\s+t=(['"])[\s\S]*?\1/g, '');
  return isNumeric ? withoutType : withoutType + ' t="inlineStr"';
}

function removeTrainingImportCellValue_(innerXml) {
  return String(innerXml || '')
    .replace(/<(v|is|f)\b[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/<(v|is|f)\b[^>]*\/>/g, '');
}

function populateTrainingImportRowXml_(rowXml, values, rowNumber) {
  const seenColumns = new Set();
  const updatedRow = rowXml.replace(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (cellXml, attributes, innerXml) => {
    const referenceMatch = attributes.match(/\br="([A-Z]+)(\d+)"/);
    if (!referenceMatch || Number(referenceMatch[2]) !== rowNumber) return cellXml;

    const columnIndex = getTrainingImportColumnIndex_(referenceMatch[1]);
    if (columnIndex < 0 || columnIndex >= TRAINING_IMPORT_HEADERS.length) return cellXml;

    if (seenColumns.has(columnIndex)) {
      throw new Error('教育訓練匯入範本第 ' + rowNumber + ' 列包含重複儲存格');
    }
    seenColumns.add(columnIndex);
    const isNumeric = TRAINING_IMPORT_NUMERIC_COLUMN_INDEXES.has(columnIndex);
    const updatedAttributes = updateTrainingImportCellAttributes_(attributes, isNumeric);
    const payload = buildTrainingImportCellPayload_(values[columnIndex], isNumeric);
    const remainingInnerXml = removeTrainingImportCellValue_(innerXml);
    const updatedInnerXml = payload + remainingInnerXml;
    return updatedInnerXml
      ? '<c' + updatedAttributes + '>' + updatedInnerXml + '</c>'
      : '<c' + updatedAttributes + '/>';
  });

  if (seenColumns.size !== TRAINING_IMPORT_HEADERS.length) {
    throw new Error('教育訓練匯入範本第 ' + rowNumber + ' 列缺少 A:N 儲存格');
  }
  return updatedRow;
}

function getTrainingImportRowElements_(sheetDataXml) {
  const rowElements = [];
  const rowPattern = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  String(sheetDataXml || '').replace(rowPattern, (rowXml, attributes, innerXml) => {
    rowElements.push({ rowXml, attributes, innerXml: String(innerXml || '') });
    return rowXml;
  });
  const rowTagCount = (String(sheetDataXml || '').match(/<row\b/g) || []).length;
  if (rowElements.length !== rowTagCount) {
    throw new Error('教育訓練匯入範本包含無法解析的列結構');
  }
  return rowElements;
}

function getTrainingImportRowNumber_(attributes) {
  const rowIndexes = [];
  String(attributes || '').replace(/(?:^|\s)r=(['"])([^'"]*)\1/g, (match, quote, value) => {
    rowIndexes.push(value);
    return match;
  });
  if (rowIndexes.length !== 1 || !/^[1-9]\d*$/.test(rowIndexes[0])) {
    throw new Error('教育訓練匯入範本每列必須有且僅有一個正整數 r 列索引');
  }
  return Number(rowIndexes[0]);
}

function hasTrainingImportCellValue_(_cellXml, innerXml) {
  const content = String(innerXml || '');
  if (/<f\b/.test(content)) return true;
  const valueMatch = content.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
  if (valueMatch && decodeTrainingImportXml_(valueMatch[1]) !== '') return true;
  let inlineText = '';
  content.replace(/<t\b[^>]*>([\s\S]*?)<\/t>/g, (match, text) => {
    inlineText += decodeTrainingImportXml_(text);
    return match;
  });
  return inlineText !== '';
}

function assertTrainingImportRowCellContract_(rowElement, rowNumber) {
  rowElement.rowXml.replace(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (cellXml, attributes, innerXml) => {
    const referenceMatch = String(attributes || '').match(/\br="([A-Z]+)(\d+)"/);
    if (!referenceMatch) {
      if (hasTrainingImportCellValue_(cellXml, innerXml)) {
        throw new Error('教育訓練匯入範本第 ' + rowNumber + ' 列包含未索引的資料儲存格');
      }
      return cellXml;
    }
    const columnIndex = getTrainingImportColumnIndex_(referenceMatch[1]);
    if (columnIndex < 0 || columnIndex >= TRAINING_IMPORT_HEADERS.length) return cellXml;
    const referencedRowNumber = Number(referenceMatch[2]);
    if (referencedRowNumber !== rowNumber) {
      throw new Error(
        '教育訓練匯入範本儲存格列索引不符：'
        + referenceMatch[1]
        + referenceMatch[2]
      );
    }
    if (rowNumber > 1000 && hasTrainingImportCellValue_(cellXml, innerXml)) {
      throw new Error(
        '教育訓練匯入範本資料範圍外不得包含 A:N 值：'
        + referenceMatch[1]
        + rowNumber
      );
    }
    return cellXml;
  });
}

function indexTrainingImportSheetRows_(sheetXml) {
  const xml = String(sheetXml || '');
  const sheetDataMatch = xml.match(/<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/);
  if (!sheetDataMatch) throw new Error('教育訓練匯入範本缺少 sheetData');

  const rowsByNumber = new Map();
  getTrainingImportRowElements_(sheetDataMatch[0]).forEach((rowElement) => {
    const rowNumber = getTrainingImportRowNumber_(rowElement.attributes);
    if (rowsByNumber.has(rowNumber)) {
      throw new Error('教育訓練匯入範本包含重複列索引：' + rowNumber);
    }
    rowsByNumber.set(rowNumber, rowElement.rowXml);
    assertTrainingImportRowCellContract_(rowElement, rowNumber);
  });

  for (let rowNumber = 1; rowNumber <= 1000; rowNumber += 1) {
    if (!rowsByNumber.has(rowNumber)) {
      throw new Error('教育訓練匯入範本缺少第 ' + rowNumber + ' 列');
    }
  }
  return {
    sheetDataMatch,
    sheetDataXml: sheetDataMatch[0],
    rowsByNumber
  };
}

/**
 * 只替換範本資料列，避免重建工作簿時破壞既有樣式、驗證規則與註解。
 *
 * @param {string} sheetXml - 原始第一張工作表 XML
 * @param {Array<Array<*>>} rows - A:N 共 14 欄的匯入資料
 * @returns {string} 保留範本結構的工作表 XML
 */
function populateTrainingImportSheetXml_(sheetXml, rows) {
  validateTrainingImportRows_(rows);
  const xml = String(sheetXml || '');
  const indexedSheet = indexTrainingImportSheetRows_(xml);
  const sheetDataMatch = indexedSheet.sheetDataMatch;

  const originalSheetData = indexedSheet.sheetDataXml;
  const updatedSheetData = originalSheetData.replace(
    /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g,
    (rowXml, attributes) => {
      const rowNumber = getTrainingImportRowNumber_(attributes);
      if (rowNumber === 1 || rowNumber > 1000) return rowXml;
      const values = rowNumber - 2 < rows.length
        ? rows[rowNumber - 2]
        : new Array(TRAINING_IMPORT_HEADERS.length).fill('');
      return populateTrainingImportRowXml_(rowXml, values, rowNumber);
    }
  );

  return xml.slice(0, sheetDataMatch.index)
    + updatedSheetData
    + xml.slice(sheetDataMatch.index + originalSheetData.length);
}

function getTrainingImportPartMap_(parts) {
  const partMap = new Map();
  (Array.isArray(parts) ? parts : []).forEach((part) => {
    const name = part && typeof part.getName === 'function' ? part.getName() : '';
    if (!name) return;
    if (partMap.has(name)) throw new Error('教育訓練匯入範本包含重複 ZIP part：' + name);
    partMap.set(name, part);
  });
  return partMap;
}

function requireTrainingImportPart_(partMap, name) {
  const part = partMap.get(name);
  if (!part) throw new Error('教育訓練匯入範本缺少 ZIP part：' + name);
  return part;
}

function resolveTrainingImportRelationshipTarget_(relationshipPartName, target) {
  const relationshipPath = String(relationshipPartName || '');
  const rawTarget = String(target || '');
  const relationshipFolderMarker = '/_rels/';
  const markerIndex = relationshipPath.indexOf(relationshipFolderMarker);
  const baseDirectory = relationshipPath === '_rels/.rels'
    ? ''
    : markerIndex >= 0 ? relationshipPath.slice(0, markerIndex) : '';
  const unresolvedPath = rawTarget.charAt(0) === '/'
    ? rawTarget.slice(1)
    : (baseDirectory ? baseDirectory + '/' : '') + rawTarget;
  const resolvedSegments = [];

  unresolvedPath.split('/').forEach((segment) => {
    if (!segment || segment === '.') return;
    if (segment === '..') {
      if (resolvedSegments.length > 0) resolvedSegments.pop();
      return;
    }
    resolvedSegments.push(segment);
  });
  return resolvedSegments.join('/');
}

function validateTrainingImportRelationshipTargets_(partMap) {
  partMap.forEach((relationshipBlob, relationshipPartName) => {
    if (!/(^|\/)_rels\/[^/]+\.rels$/.test(relationshipPartName)) return;
    const relationshipsXml = relationshipBlob.getDataAsString();
    String(relationshipsXml || '').replace(
      /<Relationship\b([^>]*)\/?\s*>/g,
      (relationshipXml, attributes) => {
        const targetMode = getTrainingImportXmlAttribute_(attributes, 'TargetMode');
        if (String(targetMode || '').toLowerCase() === 'external') return relationshipXml;
        const target = getTrainingImportXmlAttribute_(attributes, 'Target');
        if (!target) return relationshipXml;
        const resolvedTarget = resolveTrainingImportRelationshipTarget_(relationshipPartName, target);
        if (!partMap.has(resolvedTarget)) {
          throw new Error(
            '教育訓練匯入範本關聯目標不存在：'
            + relationshipPartName
            + ' → '
            + resolvedTarget
          );
        }
        return relationshipXml;
      }
    );
  });
}

function getTrainingImportXmlAttribute_(attributes, name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = String(attributes || '').match(new RegExp('(?:^|\\s)' + escapedName + '="([^"]*)"'));
  return match ? decodeTrainingImportXml_(match[1]) : '';
}

function parseTrainingImportWorkbookSheets_(workbookXml) {
  const sheets = [];
  String(workbookXml || '').replace(/<sheet\b([^>]*)\/?\s*>/g, (sheetXml, attributes) => {
    sheets.push({
      name: getTrainingImportXmlAttribute_(attributes, 'name'),
      relationshipId: getTrainingImportXmlAttribute_(attributes, 'r:id')
    });
    return sheetXml;
  });
  return sheets;
}

function parseTrainingImportWorkbookRelationships_(relationshipsXml) {
  const relationshipsById = new Map();
  String(relationshipsXml || '').replace(/<Relationship\b([^>]*)\/?\s*>/g, (relationshipXml, attributes) => {
    const id = getTrainingImportXmlAttribute_(attributes, 'Id');
    if (!id) return relationshipXml;
    if (relationshipsById.has(id)) {
      throw new Error('教育訓練匯入範本工作簿包含重複關聯：' + id);
    }
    relationshipsById.set(id, {
      type: getTrainingImportXmlAttribute_(attributes, 'Type'),
      target: getTrainingImportXmlAttribute_(attributes, 'Target')
    });
    return relationshipXml;
  });
  return relationshipsById;
}

function resolveTrainingImportWorkbookTarget_(target) {
  const rawPath = String(target || '');
  const absolutePath = rawPath.charAt(0) === '/' ? rawPath.slice(1) : 'xl/' + rawPath;
  const resolvedSegments = [];
  absolutePath.split('/').forEach((segment) => {
    if (!segment || segment === '.') return;
    if (segment === '..') {
      resolvedSegments.pop();
      return;
    }
    resolvedSegments.push(segment);
  });
  return resolvedSegments.join('/');
}

function validateTrainingImportWorkbookRelationships_(workbookSheets, relationshipsXml) {
  const relationshipsById = parseTrainingImportWorkbookRelationships_(relationshipsXml);
  workbookSheets.forEach((sheet, index) => {
    const relationship = relationshipsById.get(sheet.relationshipId);
    const expectedTarget = 'xl/worksheets/sheet' + (index + 1) + '.xml';
    if (!relationship
        || relationship.type !== TRAINING_IMPORT_WORKSHEET_RELATIONSHIP_TYPE
        || resolveTrainingImportWorkbookTarget_(relationship.target) !== expectedTarget) {
      throw new Error(
        '教育訓練匯入範本工作表關聯不符：'
        + (sheet.relationshipId || '(缺少 r:id)')
        + ' 應指向 '
        + expectedTarget
      );
    }
  });
}

function parseTrainingImportSharedStrings_(sharedStringsXml) {
  const values = [];
  String(sharedStringsXml || '').replace(/<si\b[^>]*>([\s\S]*?)<\/si>/g, (_, itemXml) => {
    let value = '';
    itemXml.replace(/<t\b[^>]*>([\s\S]*?)<\/t>/g, (_match, text) => {
      value += decodeTrainingImportXml_(text);
      return _match;
    });
    values.push(value);
    return _;
  });
  return values;
}

function findTrainingImportRowXml_(sheetXml, rowNumber) {
  return indexTrainingImportSheetRows_(sheetXml).rowsByNumber.get(Number(rowNumber)) || '';
}

function parseTrainingImportRowCells_(sheetXml, rowNumber, sharedStrings, rowsByNumber) {
  const rowXml = rowsByNumber
    ? rowsByNumber.get(Number(rowNumber)) || ''
    : findTrainingImportRowXml_(sheetXml, rowNumber);
  if (!rowXml) throw new Error('教育訓練匯入工作表缺少第 ' + rowNumber + ' 列');

  const cells = new Array(TRAINING_IMPORT_HEADERS.length).fill(null);
  const seenColumns = new Set();
  rowXml.replace(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (cellXml, attributes, innerXml) => {
    const referenceMatch = attributes.match(/\br="([A-Z]+)(\d+)"/);
    if (!referenceMatch || Number(referenceMatch[2]) !== rowNumber) return cellXml;
    const columnIndex = getTrainingImportColumnIndex_(referenceMatch[1]);
    if (columnIndex < 0 || columnIndex >= TRAINING_IMPORT_HEADERS.length) return cellXml;

    if (seenColumns.has(columnIndex)) {
      throw new Error('教育訓練匯入工作表第 ' + rowNumber + ' 列包含重複儲存格');
    }
    seenColumns.add(columnIndex);
    const typeMatch = attributes.match(/\bt="([^"]+)"/);
    const type = typeMatch ? typeMatch[1] : '';
    const content = String(innerXml || '');
    let value = '';
    if (type === 'inlineStr') {
      content.replace(/<t\b[^>]*>([\s\S]*?)<\/t>/g, (match, text) => {
        value += decodeTrainingImportXml_(text);
        return match;
      });
    } else {
      const valueMatch = content.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
      if (valueMatch) {
        const rawValue = decodeTrainingImportXml_(valueMatch[1]);
        value = type === 's' ? sharedStrings[Number(rawValue)] : rawValue;
      }
    }
    cells[columnIndex] = {
      reference: referenceMatch[1] + rowNumber,
      type,
      value,
      hasFormula: /<f\b/.test(content),
      hasValue: /<v\b/.test(content),
      hasInlineString: /<is\b/.test(content)
    };
    return cellXml;
  });

  if (seenColumns.size !== TRAINING_IMPORT_HEADERS.length) {
    throw new Error('教育訓練匯入工作表第 ' + rowNumber + ' 列缺少 A:N 儲存格');
  }
  return cells;
}

function parseTrainingImportRowValues_(sheetXml, rowNumber, sharedStrings) {
  return parseTrainingImportRowCells_(sheetXml, rowNumber, sharedStrings)
    .map((cell) => cell.value);
}

function validateTrainingImportRowStructure_(cells, expectedRow, rowNumber) {
  const isUsedRow = Boolean(expectedRow);
  cells.forEach((cell, columnIndex) => {
    if (cell.hasFormula) {
      throw new Error('教育訓練匯入資料 ' + cell.reference + ' 不得包含公式');
    }
    if (!isUsedRow) {
      if (cell.hasValue || cell.hasInlineString) {
        throw new Error('教育訓練匯入資料筆數與預期列數不符：' + cell.reference + ' 未完整清空');
      }
      return;
    }

    const expectedValue = expectedRow[columnIndex];
    const isEmptyExpectedValue = expectedValue === ''
      || expectedValue === null
      || expectedValue === undefined;
    if (TRAINING_IMPORT_NUMERIC_COLUMN_INDEXES.has(columnIndex)) {
      if (cell.type || cell.hasInlineString || (!isEmptyExpectedValue && !cell.hasValue)) {
        throw new Error('教育訓練匯入資料 ' + cell.reference + ' 必須為數值儲存格');
      }
      return;
    }
    if (cell.type !== 'inlineStr' || cell.hasValue || (!isEmptyExpectedValue && !cell.hasInlineString)) {
      throw new Error('教育訓練匯入資料 ' + cell.reference + ' 必須為 inlineStr 文字儲存格');
    }
  });
}

/**
 * 在寫入前鎖定官方範本的工作表與欄位契約，避免把資料套入錯誤版本。
 *
 * @param {Array<Object>} parts - Utilities.unzip() 回傳的 Blob 陣列
 * @returns {{sheetBlob: Object, sheetXml: string}} 第一張工作表 Blob 與 XML
 */
function validateTrainingImportTemplateParts_(parts) {
  const partMap = getTrainingImportPartMap_(parts);
  TRAINING_IMPORT_TEMPLATE_REQUIRED_PART_NAMES.forEach((name) => {
    requireTrainingImportPart_(partMap, name);
  });
  validateTrainingImportRelationshipTargets_(partMap);
  const workbookBlob = requireTrainingImportPart_(partMap, 'xl/workbook.xml');
  const workbookRelationshipsBlob = requireTrainingImportPart_(partMap, 'xl/_rels/workbook.xml.rels');
  const sharedStringsBlob = requireTrainingImportPart_(partMap, 'xl/sharedStrings.xml');
  const sheetBlob = requireTrainingImportPart_(partMap, 'xl/worksheets/sheet1.xml');
  const workbookXml = workbookBlob.getDataAsString();
  const workbookSheets = parseTrainingImportWorkbookSheets_(workbookXml);
  if (workbookSheets.length !== TRAINING_IMPORT_TEMPLATE_SHEET_NAMES.length
      || workbookSheets.some((sheet, index) => sheet.name !== TRAINING_IMPORT_TEMPLATE_SHEET_NAMES[index])) {
    throw new Error('教育訓練匯入範本工作表名稱或順序不符');
  }
  validateTrainingImportWorkbookRelationships_(
    workbookSheets,
    workbookRelationshipsBlob.getDataAsString()
  );

  const sharedStrings = parseTrainingImportSharedStrings_(sharedStringsBlob.getDataAsString());
  const sheetXml = sheetBlob.getDataAsString();
  const indexedSheet = indexTrainingImportSheetRows_(sheetXml);
  const headers = parseTrainingImportRowCells_(
    sheetXml,
    1,
    sharedStrings,
    indexedSheet.rowsByNumber
  ).map((cell) => cell.value);
  if (headers.some((header, index) => header !== TRAINING_IMPORT_HEADERS[index])) {
    throw new Error('教育訓練匯入範本 A1:N1 欄位不符');
  }
  return { sheetBlob, sheetXml, sheetRowsByNumber: indexedSheet.rowsByNumber };
}

/**
 * 以副本將 XLSX 暫時標記為 ZIP 後解包，避免改變後續寄送附件的 XLSX MIME。
 *
 * @param {Object} workbookBlob - XLSX 活頁簿 Blob
 * @returns {Array<Object>} OOXML ZIP 內的檔案 Blob
 */
function unzipTrainingImportWorkbook_(workbookBlob) {
  if (!workbookBlob || typeof workbookBlob.copyBlob !== 'function') {
    throw new Error('教育訓練匯入活頁簿無法建立解壓用副本');
  }
  const zipBlob = workbookBlob.copyBlob().setContentType(TRAINING_IMPORT_ZIP_MIME_TYPE);
  return Utilities.unzip(zipBlob);
}

/**
 * 以原始 ZIP parts 重組附件，使非資料工作表與 OOXML 關聯完整保留。
 *
 * @param {Object} templateBlob - 官方 XLSX 範本 Blob
 * @param {Array<Array<*>>} rows - A:N 匯入資料
 * @param {string} filename - 產出附件檔名
 * @returns {Object} XLSX Blob
 */
function buildTrainingImportWorkbookBlob_(templateBlob, rows, filename) {
  const parts = unzipTrainingImportWorkbook_(templateBlob);
  const validated = validateTrainingImportTemplateParts_(parts);
  const updatedXml = populateTrainingImportSheetXml_(validated.sheetXml, rows);
  const updatedParts = parts.map((part) => part.getName() === 'xl/worksheets/sheet1.xml'
    ? Utilities.newBlob(updatedXml, 'application/xml', part.getName())
    : part);
  return Utilities.zip(updatedParts, filename)
    .setName(filename)
    .setContentType(TRAINING_IMPORT_XLSX_MIME_TYPE);
}

function normalizeTrainingImportExpectedCell_(value, columnIndex) {
  return TRAINING_IMPORT_NUMERIC_COLUMN_INDEXES.has(columnIndex)
    ? String(Number(value))
    : String(value === null || value === undefined ? '' : value);
}

/**
 * 附件寄出前重新解包核對，讓任何 ZIP、欄位或資料列損壞都能安全中止寄信。
 *
 * @param {Object} blob - 已產生的 XLSX Blob
 * @param {Array<Array<*>>} expectedRows - 預期 A:N 匯入資料
 * @throws {Error} 結構或資料與預期不符時拋出
 */
function verifyTrainingImportWorkbookBlob_(blob, expectedRows) {
  validateTrainingImportRows_(expectedRows);
  const parts = unzipTrainingImportWorkbook_(blob);
  const validated = validateTrainingImportTemplateParts_(parts);
  const partMap = getTrainingImportPartMap_(parts);
  const sharedStrings = parseTrainingImportSharedStrings_(
    requireTrainingImportPart_(partMap, 'xl/sharedStrings.xml').getDataAsString()
  );

  expectedRows.forEach((expectedRow, rowIndex) => {
    const rowNumber = rowIndex + 2;
    const actualCells = parseTrainingImportRowCells_(
      validated.sheetXml,
      rowNumber,
      sharedStrings,
      validated.sheetRowsByNumber
    );
    validateTrainingImportRowStructure_(actualCells, expectedRow, rowNumber);
    const actualRow = actualCells.map((cell) => cell.value);
    expectedRow.forEach((expectedValue, columnIndex) => {
      const expected = normalizeTrainingImportExpectedCell_(expectedValue, columnIndex);
      const actual = String(actualRow[columnIndex] === undefined ? '' : actualRow[columnIndex]);
      if (actual !== expected) {
        const cellReference = getTrainingImportColumnName_(columnIndex) + rowNumber;
        throw new Error('教育訓練匯入資料 ' + cellReference + ' 與預期資料不符');
      }
    });
  });

  for (let rowNumber = expectedRows.length + 2; rowNumber <= 1000; rowNumber += 1) {
    const unusedCells = parseTrainingImportRowCells_(
      validated.sheetXml,
      rowNumber,
      sharedStrings,
      validated.sheetRowsByNumber
    );
    validateTrainingImportRowStructure_(unusedCells, null, rowNumber);
    const values = unusedCells.map((cell) => cell.value);
    if (values.some((value) => String(value || '') !== '')) {
      throw new Error('教育訓練匯入資料筆數與預期列數不符');
    }
  }
}

/**
 * 讀取伺服器端匯入設定，避免瀏覽器覆寫固定收件人或 Drive 範本。
 *
 * @returns {{recipientEmail: string, templateFileId: string}} 正規化後的必要設定
 * @throws {Error} Script Property 缺漏或收件人格式錯誤時拋出
 */
function getTrainingImportConfig_() {
  const scriptProperties = PropertiesService.getScriptProperties();
  const recipientKey = MENTION_CONFIG.trainingImportRecipientPropertyKey;
  const templateKey = MENTION_CONFIG.trainingImportTemplatePropertyKey;
  const recipientEmail = normalizeEmail_(scriptProperties.getProperty(recipientKey));
  const templateFileId = String(scriptProperties.getProperty(templateKey) || '').trim();

  if (!recipientEmail) {
    throw new Error('缺少 Script Property：' + recipientKey);
  }
  if (!isValidEmail_(recipientEmail)) {
    throw new Error('Script Property ' + recipientKey + ' 的 Email 格式錯誤');
  }
  if (!templateFileId) {
    throw new Error('缺少 Script Property：' + templateKey);
  }

  return { recipientEmail, templateFileId };
}

function readTrainingImportSheetRows_(spreadsheetCandidates, sheetName) {
  for (let index = 0; index < spreadsheetCandidates.length; index += 1) {
    const spreadsheet = spreadsheetCandidates[index];
    if (!spreadsheet || typeof spreadsheet.getSheetByName !== 'function') continue;
    const sheet = spreadsheet.getSheetByName(sheetName);
    if (!sheet) continue;
    if (sheet.getLastRow() < 1) {
      return { spreadsheet, sheet, rows: [], displayRows: [] };
    }
    const range = sheet.getDataRange();
    const displayRows = range.getDisplayValues();
    const rows = typeof range.getValues === 'function'
      ? range.getValues()
      : displayRows;
    return { spreadsheet, sheet, rows, displayRows };
  }
  return { spreadsheet: null, sheet: null, rows: [], displayRows: [] };
}

function deduplicateTrainingImportSpreadsheets_(spreadsheetCandidates) {
  const unique = [];
  const seenIds = new Set();
  const seenObjects = new Set();
  (Array.isArray(spreadsheetCandidates) ? spreadsheetCandidates : []).forEach((spreadsheet) => {
    if (!spreadsheet || seenObjects.has(spreadsheet)) return;
    let spreadsheetId = '';
    try {
      spreadsheetId = typeof spreadsheet.getId === 'function'
        ? String(spreadsheet.getId() || '').trim()
        : '';
    } catch (error) {
      spreadsheetId = '';
    }
    if (spreadsheetId && seenIds.has(spreadsheetId)) return;
    if (spreadsheetId) seenIds.add(spreadsheetId);
    seenObjects.add(spreadsheet);
    unique.push(spreadsheet);
  });
  return unique;
}

function assertTrainingImportLogRows_(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const header = Array.isArray(rows[0]) ? rows[0] : [];
  const headerMatches = TRAINING_IMPORT_LOG_HEADERS.every(
    (expected, index) => String(header[index] || '') === expected
  );
  const hasUnexpectedHeader = header.slice(TRAINING_IMPORT_LOG_HEADERS.length)
    .some((value) => String(value || '') !== '');
  if (!headerMatches || hasUnexpectedHeader) {
    throw new Error('訓練匯出台帳表頭與固定 14 欄合約不符');
  }
}

function hasTrainingImportLogHistory_(rows) {
  return (Array.isArray(rows) ? rows.slice(1) : []).some((row) => (
    (Array.isArray(row) ? row : []).some((value) => String(value || '').trim() !== '')
  ));
}

function resolveTrainingImportLogSource_(spreadsheetCandidates, fallbackSpreadsheet) {
  const ledgerSources = [];
  deduplicateTrainingImportSpreadsheets_(spreadsheetCandidates).forEach((spreadsheet) => {
    if (!spreadsheet || typeof spreadsheet.getSheetByName !== 'function') return;
    const sheet = spreadsheet.getSheetByName(MENTION_CONFIG.trainingImportLogSheetName);
    if (!sheet) return;
    let rows = [];
    if (sheet.getLastRow() >= 1) {
      rows = sheet.getDataRange().getDisplayValues();
      assertTrainingImportLogRows_(rows);
    }
    ledgerSources.push({
      spreadsheet,
      sheet,
      rows,
      hasHistory: hasTrainingImportLogHistory_(rows)
    });
  });

  const historySources = ledgerSources.filter((source) => source.hasHistory);
  if (historySources.length > 1) {
    throw new Error('發現多個含歷史資料的訓練匯出台帳，請先人工對帳與整併');
  }
  if (historySources.length === 1) return historySources[0];
  if (ledgerSources.length > 0) return ledgerSources[0];
  return {
    spreadsheet: fallbackSpreadsheet,
    sheet: null,
    rows: [],
    hasHistory: false
  };
}

/**
 * 一次建立匯入預覽所需的 Sheet 快照，並保留訓練紀錄與既有台帳的實際試算表來源。
 *
 * @returns {Object} 試算表、六類顯示值資料列及通知領域上下文
 */
function readTrainingImportSource_(options) {
  const opts = options || {};
  let masterSpreadsheet = null;
  let activeSpreadsheet = null;

  try {
    masterSpreadsheet = getMasterSpreadsheet_();
  } catch (error) {
    console.warn('讀取教育訓練匯入主檔失敗:', error && error.message ? error.message : error);
  }
  try {
    activeSpreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  } catch (error) {
    console.warn('讀取教育訓練匯入作用中試算表失敗:', error && error.message ? error.message : error);
  }

  const spreadsheetCandidates = deduplicateTrainingImportSpreadsheets_([
    masterSpreadsheet,
    activeSpreadsheet
  ]);
  if (spreadsheetCandidates.length === 0) {
    throw new Error('找不到教育訓練資料來源試算表');
  }

  const trainingSource = readTrainingImportSheetRows_(spreadsheetCandidates, MENTION_CONFIG.quizRecordSheetName);
  const progressSource = readTrainingImportSheetRows_(spreadsheetCandidates, MENTION_CONFIG.progressSheetName);
  const trainingSpreadsheet = trainingSource.spreadsheet || activeSpreadsheet || masterSpreadsheet;
  if (opts.coursesOnly) {
    return {
      spreadsheet: trainingSpreadsheet,
      trainingRows: trainingSource.rows,
      trainingDisplayRows: trainingSource.displayRows,
      progressRows: progressSource.rows,
      progressDisplayRows: progressSource.displayRows
    };
  }

  const personnelSource = readTrainingImportSheetRows_(spreadsheetCandidates, MENTION_CONFIG.personnelSheetName);
  const assignmentSource = readTrainingImportSheetRows_(spreadsheetCandidates, MENTION_CONFIG.assignmentSheetName);
  const orgSource = readTrainingImportSheetRows_(spreadsheetCandidates, MENTION_CONFIG.orgSheetName);
  const logCandidates = [trainingSpreadsheet].concat(spreadsheetCandidates);
  const logSource = resolveTrainingImportLogSource_(logCandidates, trainingSpreadsheet);
  const logSpreadsheet = logSource.spreadsheet || trainingSpreadsheet;

  const context = buildMentionContext_({
    sourceRows: {
      personnelRows: personnelSource.displayRows,
      assignmentRows: assignmentSource.displayRows,
      orgRows: orgSource.displayRows,
      trainingRows: trainingSource.rows,
      progressRows: progressSource.rows
    }
  });
  return {
    spreadsheet: trainingSpreadsheet,
    logSpreadsheet,
    personnelRows: personnelSource.displayRows,
    assignmentRows: assignmentSource.displayRows,
    orgRows: orgSource.displayRows,
    trainingRows: trainingSource.rows,
    trainingDisplayRows: trainingSource.displayRows,
    progressRows: progressSource.rows,
    progressDisplayRows: progressSource.displayRows,
    logRows: logSource.rows,
    context
  };
}

/**
 * 雜湊僅涵蓋會影響收件人、稱呼及附件列的權威欄位，供寄送前偵測預覽漂移。
 *
 * @param {Object} snapshot - 伺服器重建的匯入預覽
 * @returns {string} 小寫 SHA-256 十六進位字串
 */
function buildTrainingImportPreviewHash_(snapshot) {
  const hashInput = JSON.stringify([
    snapshot.courseTitle,
    snapshot.recipientEmail,
    snapshot.attachmentName,
    snapshot.rows,
    snapshot.recipientGivenName,
    snapshot.senderGivenName
  ]);
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    hashInput,
    Utilities.Charset.UTF_8
  );
  return digest.map((byte) => ('0' + ((byte + 256) % 256).toString(16)).slice(-2)).join('');
}

function getTrainingImportBlobSize_(blob) {
  if (!blob || typeof blob.getBytes !== 'function') {
    throw new Error('教育訓練匯入範本無法讀取檔案大小');
  }
  return blob.getBytes().length;
}

function assertTrainingImportAttachmentSize_(size, label) {
  if (!Number.isFinite(Number(size)) || Number(size) < 0) {
    throw new Error(label + '大小無法判定');
  }
  if (Number(size) > MENTION_CONFIG.trainingImportMaxAttachmentBytes) {
    throw new Error(label + '大小超過 20 MiB 限制');
  }
}

function getTrainingImportTemplateBlob_(templateFileId) {
  const templateFile = DriveApp.getFileById(templateFileId);
  const mimeType = String(templateFile.getMimeType() || '').trim();
  if (mimeType !== TRAINING_IMPORT_XLSX_MIME_TYPE) {
    throw new Error('教育訓練匯入範本必須為 XLSX 檔案');
  }
  if (typeof templateFile.getSize === 'function') {
    assertTrainingImportAttachmentSize_(templateFile.getSize(), '教育訓練匯入來源範本');
  }
  const templateBlob = templateFile.getBlob();
  assertTrainingImportAttachmentSize_(getTrainingImportBlobSize_(templateBlob), '教育訓練匯入來源範本');
  validateTrainingImportTemplateParts_(unzipTrainingImportWorkbook_(templateBlob));
  return templateBlob;
}

function normalizeTrainingImportPreviewError_(error) {
  const source = error && typeof error === 'object' ? error : { message: error };
  return {
    email: normalizeEmail_(source.email),
    name: String(source.name || '').trim(),
    message: String(source.message || '').trim()
  };
}

function isTrainingImportIdentityConfigError_(error) {
  return /^收件人|^寄件人/.test(String(error && error.message || ''));
}

/**
 * 每次由 Sheet、Script Properties 與 Drive 重建完整快照，供預覽及寄送共用同一信任邊界。
 *
 * @param {string} courseTitle - 後端課程清單中的完整課程名稱
 * @returns {Object} 含伺服器內部引用的權威預覽快照
 */
function buildAuthoritativeTrainingImportPreview_(courseTitle) {
  const normalizedCourseTitle = String(courseTitle || '').trim();
  if (!normalizedCourseTitle) throw new Error('請選擇要匯出的課程');

  const source = readTrainingImportSource_();
  const courseOptions = buildTrainingImportCourseOptions_(source.trainingRows, source.progressRows);
  if (!courseOptions.some((course) => course.courseTitle === normalizedCourseTitle)) {
    throw new Error('所選課程不在目前可匯出的課程清單中');
  }

  const config = getTrainingImportConfig_();
  const viewerEmail = normalizeEmail_(getCurrentUserEmail());
  const dataset = buildTrainingImportDataset_({
    courseTitle: normalizedCourseTitle,
    personnelRows: source.personnelRows,
    trainingRows: source.trainingRows,
    progressRows: source.progressRows,
    logRows: source.logRows,
    context: source.context,
    recipientEmail: config.recipientEmail,
    viewerEmail
  });

  const identityErrors = dataset.errors.filter(isTrainingImportIdentityConfigError_);
  if (identityErrors.length > 0) {
    throw new Error(
      '教育訓練匯入設定錯誤：'
      + identityErrors.map((error) => error.message).filter(Boolean).join('；')
    );
  }

  const templateBlob = getTrainingImportTemplateBlob_(config.templateFileId);
  const previewErrors = dataset.errors
    .filter((error) => !isTrainingImportIdentityConfigError_(error))
    .map(normalizeTrainingImportPreviewError_)
    .filter((error) => error.message);
  if (dataset.rows.length === 0) {
    let reason = '此課程目前沒有新增待寄資料。';
    if (dataset.preparing.length > 0) {
      reason = '目前沒有新增待寄資料；尚有 '
        + dataset.preparing.length
        + ' 筆準備寄送紀錄需人工確認。';
    } else if (dataset.alreadySent.length > 0) {
      reason = '此課程目前沒有新增待寄資料；合格資料均已寄出。';
    }
    previewErrors.push({ email: '', name: '', message: reason });
  }
  if (dataset.rows.length > MENTION_CONFIG.trainingImportMaxRows) {
    previewErrors.push({
      email: '',
      name: '',
      message: '教育訓練匯入範本單次最多可寄送 999 筆資料'
    });
  }
  const canSend = previewErrors.length === 0 && dataset.rows.length > 0;
  if (canSend) {
    validateTrainingImportRows_(dataset.rows);
    const generatedWorkbook = buildTrainingImportWorkbookBlob_(
      templateBlob,
      dataset.rows,
      dataset.attachmentName
    );
    assertTrainingImportAttachmentSize_(
      getTrainingImportBlobSize_(generatedWorkbook),
      '教育訓練匯入產出附件'
    );
    verifyTrainingImportWorkbookBlob_(generatedWorkbook, dataset.rows);
  }

  const snapshot = Object.assign({}, dataset, {
    errors: previewErrors,
    recipientEmail: config.recipientEmail,
    viewerEmail,
    pendingCount: dataset.pendingLearners.length,
    alreadySentCount: dataset.alreadySent.length,
    preparingCount: dataset.preparing.length,
    retryableFailureCount: dataset.retryableFailures.length,
    errorCount: previewErrors.length,
    headers: TRAINING_IMPORT_HEADERS.slice(),
    canSend,
    message: previewErrors.map((error) => error.message).join('；'),
    source,
    context: source.context,
    templateBlob
  });
  snapshot.previewHash = canSend ? buildTrainingImportPreviewHash_(snapshot) : '';
  return snapshot;
}

/**
 * 公開課程清單僅由目前伺服器資料推導，避免接受瀏覽器自行宣告的課程。
 *
 * @returns {{success: boolean, courses?: Array<Object>, message?: string}} GAS 可序列化結果
 */
function listTrainingImportCourses() {
  try {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      throw new Error('權限不足：您無法使用教育訓練匯入功能');
    }
    const source = readTrainingImportSource_({ coursesOnly: true });
    return {
      success: true,
      courses: buildTrainingImportCourseOptions_(source.trainingRows, source.progressRows)
    };
  } catch (error) {
    return {
      success: false,
      message: error && error.message ? error.message : String(error)
    };
  }
}

function buildPublicTrainingImportPreviewDto_(snapshot) {
  const source = snapshot || {};
  return {
    success: true,
    canSend: Boolean(source.canSend),
    courseTitle: String(source.courseTitle || ''),
    headers: Array.isArray(source.headers) ? source.headers : [],
    rows: Array.isArray(source.rows) ? source.rows : [],
    recipientEmail: String(source.recipientEmail || ''),
    subject: String(source.subject || ''),
    htmlBody: String(source.htmlBody || ''),
    attachmentName: String(source.attachmentName || ''),
    previewHash: String(source.previewHash || ''),
    pendingCount: Number(source.pendingCount || 0),
    alreadySentCount: Number(source.alreadySentCount || 0),
    preparingCount: Number(source.preparingCount || 0),
    retryableFailureCount: Number(source.retryableFailureCount || 0),
    errorCount: Number(source.errorCount || 0),
    errors: Array.isArray(source.errors) ? source.errors : [],
    message: String(source.message || '')
  };
}

/**
 * 公開預覽只揭露純資料，Blob、試算表及含 Map 的上下文留在伺服器端。
 *
 * @param {Object} payload - 僅採用 courseTitle，其餘欄位一律忽略
 * @returns {Object} GAS 可序列化預覽或錯誤結果
 */
function previewTrainingImportEmail(payload) {
  try {
    const viewerEmail = getCurrentUserEmail();
    if (!canAccessMention_(viewerEmail)) {
      throw new Error('權限不足：您無法使用教育訓練匯入功能');
    }
    const courseTitle = String(payload && payload.courseTitle || '').trim();
    const snapshot = buildAuthoritativeTrainingImportPreview_(courseTitle);
    return buildPublicTrainingImportPreviewDto_(snapshot);
  } catch (error) {
    return {
      success: false,
      message: error && error.message ? error.message : String(error)
    };
  }
}

/**
 * 取得教育訓練匯出台帳，首次建立時立即寫入固定表頭並 flush。
 *
 * @param {Object} spreadsheet - 與訓練紀錄相同的試算表
 * @returns {Object} 訓練匯出紀錄工作表
 */
function getOrCreateTrainingImportLogSheet_(spreadsheet) {
  if (!spreadsheet || typeof spreadsheet.getSheetByName !== 'function') {
    throw new Error('找不到教育訓練匯出台帳所屬試算表');
  }

  let sheet = spreadsheet.getSheetByName(MENTION_CONFIG.trainingImportLogSheetName);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(MENTION_CONFIG.trainingImportLogSheetName);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, TRAINING_IMPORT_LOG_HEADERS.length)
      .setValues([TRAINING_IMPORT_LOG_HEADERS.slice()]);
    SpreadsheetApp.flush();
  } else {
    assertTrainingImportLogRows_(sheet.getDataRange().getDisplayValues());
  }
  return sheet;
}

/**
 * 在發信前逐筆保留唯一鍵，讓同一把 Script Lock 下的後續請求看見準備中狀態。
 *
 * @param {Object} sheet - 訓練匯出紀錄工作表
 * @param {Object} snapshot - 鎖內重建的權威預覽
 * @param {string} batchId - 同一封信共用的批次 ID
 * @param {string} nowText - 台北時區建立時間
 * @returns {number} 保留筆數
 */
function reserveTrainingImportBatch_(sheet, snapshot, batchId, nowText) {
  const pendingLearners = Array.isArray(snapshot && snapshot.pendingLearners)
    ? snapshot.pendingLearners
    : [];
  if (pendingLearners.length === 0) return 0;
  const reservationRows = pendingLearners.map((learner) => (
    [
      batchId,
      buildTrainingImportUniqueKey_(snapshot.courseTitle, learner.email),
      snapshot.courseTitle,
      learner.name,
      normalizeEmail_(learner.email),
      learner.completionDate,
      snapshot.recipientEmail,
      snapshot.attachmentName,
      '準備寄送',
      snapshot.viewerEmail,
      nowText,
      '',
      nowText,
      ''
    ]
  ));
  sheet.getRange(
    sheet.getLastRow() + 1,
    1,
    reservationRows.length,
    TRAINING_IMPORT_LOG_HEADERS.length
  ).setValues(reservationRows);
  return pendingLearners.length;
}

/**
 * 以單次 setValues 原子更新完整批次，避免成功寄信後留下部分已寄出、部分準備中的狀態。
 *
 * @param {Object} sheet - 訓練匯出紀錄工作表
 * @param {string} batchId - 要更新的批次 ID
 * @param {string} status - 新狀態
 * @param {Object} values - 寄送時間、更新時間及錯誤訊息
 * @returns {number} 更新筆數
 */
function updateTrainingImportBatchStatus_(sheet, batchId, status, values) {
  const updates = values || {};
  const rows = sheet.getDataRange().getDisplayValues();
  const matchingIndexes = [];
  rows.forEach((row, index) => {
    if (index > 0 && String(row[0] || '') === String(batchId || '')) {
      matchingIndexes.push(index);
    }
  });
  if (matchingIndexes.length === 0) {
    throw new Error('找不到教育訓練匯出批次：' + batchId);
  }

  const firstIndex = matchingIndexes[0];
  const lastIndex = matchingIndexes[matchingIndexes.length - 1];
  if (lastIndex - firstIndex + 1 !== matchingIndexes.length) {
    throw new Error('教育訓練匯出批次列不連續：' + batchId);
  }

  const updatedRows = matchingIndexes.map((index) => {
    const row = rows[index].slice(0, TRAINING_IMPORT_LOG_HEADERS.length);
    while (row.length < TRAINING_IMPORT_LOG_HEADERS.length) row.push('');
    row[8] = status;
    if (Object.prototype.hasOwnProperty.call(updates, 'sentAt')) row[11] = updates.sentAt;
    if (Object.prototype.hasOwnProperty.call(updates, 'updatedAt')) row[12] = updates.updatedAt;
    if (Object.prototype.hasOwnProperty.call(updates, 'error')) row[13] = updates.error;
    return row;
  });
  sheet.getRange(
    firstIndex + 1,
    1,
    updatedRows.length,
    TRAINING_IMPORT_LOG_HEADERS.length
  ).setValues(updatedRows);
  return updatedRows.length;
}

/**
 * 寄送匯入檔前在 Script Lock 內重建快照及保留唯一鍵，避免重複寄送同一完訓者。
 *
 * @param {Object} payload - 僅接受 courseTitle 與 previewHash
 * @returns {{success: boolean, batchId?: string, sentCount?: number, attachmentName?: string, message: string}}
 */
function executeTrainingImportEmail(payload) {
  const request = payload || {};
  const viewerEmail = normalizeEmail_(getCurrentUserEmail());
  if (!canAccessMention_(viewerEmail)) {
    return { success: false, message: '權限不足：您未被授權寄送教育訓練匯入檔。' };
  }

  const courseTitle = String(request.courseTitle || '').trim();
  const previewHash = String(request.previewHash || '').trim().toLowerCase();
  const lock = LockService.getScriptLock();
  let logSheet = null;
  let batchId = '';
  let reservationAtText = '';
  let attachmentName = '';
  let sentCount = 0;
  let reservationStarted = false;
  let mailAccepted = false;

  try {
    lock.waitLock(10000);
    const snapshot = buildAuthoritativeTrainingImportPreview_(courseTitle);
    if (snapshot.previewHash !== previewHash) {
      throw new Error('預覽資料已變動，請重新預覽後再寄送。');
    }
    if (!snapshot.canSend || snapshot.rows.length === 0) {
      throw new Error('目前沒有可寄送的新完課資料。');
    }
    if (MailApp.getRemainingDailyQuota() < 1) {
      throw new Error('今日 MailApp 寄件配額不足。');
    }

    logSheet = getOrCreateTrainingImportLogSheet_(snapshot.source.logSpreadsheet);
    reservationAtText = Utilities.formatDate(
      new Date(),
      'Asia/Taipei',
      'yyyy/MM/dd HH:mm:ss'
    );
    batchId = Utilities.getUuid();
    attachmentName = snapshot.attachmentName;
    sentCount = snapshot.rows.length;
    reservationStarted = true;
    reserveTrainingImportBatch_(logSheet, snapshot, batchId, reservationAtText);
    SpreadsheetApp.flush();

    const attachment = buildTrainingImportWorkbookBlob_(
      snapshot.templateBlob,
      snapshot.rows,
      snapshot.attachmentName
    );
    verifyTrainingImportWorkbookBlob_(attachment, snapshot.rows);
    MailApp.sendEmail({
      to: snapshot.recipientEmail,
      subject: snapshot.subject,
      body: snapshot.textBody,
      htmlBody: snapshot.htmlBody,
      name: resolveDefaultMentionSenderName_(viewerEmail, snapshot.context),
      attachments: [attachment]
    });
    mailAccepted = true;

    const acceptedAtText = Utilities.formatDate(
      new Date(),
      'Asia/Taipei',
      'yyyy/MM/dd HH:mm:ss'
    );
    updateTrainingImportBatchStatus_(logSheet, batchId, '已寄出', {
      sentAt: acceptedAtText,
      updatedAt: acceptedAtText,
      error: ''
    });
    SpreadsheetApp.flush();
    return {
      success: true,
      batchId,
      sentCount,
      attachmentName,
      mailAccepted: true,
      requiresManualReview: false,
      message: 'MailApp 已接受寄送要求並完成台帳記錄；最終投遞仍由郵件系統處理。'
    };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    if (reservationStarted && !mailAccepted && logSheet && batchId) {
      try {
        const failedAt = Utilities.formatDate(
          new Date(),
          'Asia/Taipei',
          'yyyy/MM/dd HH:mm:ss'
        );
        updateTrainingImportBatchStatus_(logSheet, batchId, '寄送失敗', {
          sentAt: '',
          updatedAt: failedAt,
          error: message
        });
        SpreadsheetApp.flush();
      } catch (logError) {
        console.error(
          '更新教育訓練匯出失敗狀態失敗:',
          logError && logError.message ? logError.message : logError
        );
      }
    }
    if (mailAccepted) {
      return {
        success: false,
        batchId,
        sentCount,
        attachmentName,
        mailAccepted: true,
        requiresManualReview: true,
        message: 'MailApp 已接受本批寄送要求，但台帳更新失敗；'
          + '實際投遞狀態未知，請保留「準備寄送」並以批次 ID 人工對帳。'
          + '原始錯誤：'
          + message
      };
    }
    return {
      success: false,
      batchId,
      sentCount: 0,
      attachmentName,
      mailAccepted: false,
      requiresManualReview: false,
      message
    };
  } finally {
    lock.releaseLock();
  }
}

// Each write appends a complete revision in one rectangular Sheets write.
const COURSE_DRAFT_SHEET = '課程草稿版本';
const COURSE_DRAFT_HEADERS = ['課程ID', '版本', '課程設定', '題目'];
const COURSE_QUESTION_LIMIT = 1000;

function requireCourseAdmin_() {
  const email = normalizeEmail_(getCurrentUserEmail());
  if (!canAccessCourseAdmin_(email)) throw new Error('您沒有課程管理權限。');
  return email;
}

function readCourseVersions_(sheet) {
  const count = (sheet?.getLastRow?.() || 0) - 1;
  const drafts = new Map();
  const published = new Map();
  if (count < 1) return { drafts, published };
  const rows = sheet.getRange(2, 1, count, COURSE_DRAFT_HEADERS.length).getValues();
  rows.forEach(([id, revision, metadata, question]) => {
    if (metadata) {
      const version = { metadata: JSON.parse(metadata), questions: [], initialRequired: [], requiredEmails: [] };
      drafts.set(id, version);
      if (version.metadata.publishedRevision === revision) published.set(id, version);
    }
    const draft = drafts.get(id);
    if (!draft || draft.metadata.revision !== revision) throw new Error('課程草稿版本紀錄不完整。');
    if (!question) return;
    const value = JSON.parse(question);
    if (Array.isArray(value)) {
      draft.questions.push(value);
    } else {
      if (value.initial) draft.initialRequired.push(value.email);
      if (value.required) draft.requiredEmails.push(value.email);
    }
  });
  return { drafts, published };
}

function readCourseDrafts_(sheet) {
  return readCourseVersions_(sheet).drafts;
}

/**
 * Private shared report read. Returns a Map keyed by course ID. The immutable
 * published metadata and questions are paired with the latest required roster.
 */
function readPublishedCourses_(spreadsheet) {
  const { drafts, published } = readCourseVersions_(spreadsheet.getSheetByName(COURSE_DRAFT_SHEET));
  published.forEach((course, id) => {
    const latest = drafts.get(id);
    published.set(id, { ...course, requiredEmails: latest.requiredEmails });
  });
  return published;
}

function courseDraftSheet_() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(COURSE_DRAFT_SHEET);
}

function describeCourseDraft_(draft) {
  return {
    ...draft.metadata,
    initialRequired: draft.initialRequired,
    requiredEmails: draft.requiredEmails,
    enabled: draft.questions.filter((row) => isEnabledQuestion_(row[1])).length
  };
}

function listCourseDrafts() {
  requireCourseAdmin_();
  return Array.from(readCourseDrafts_(courseDraftSheet_()).values(), describeCourseDraft_);
}

function requireDraftRevision_(draft, revision) {
  if (!draft || draft.metadata.revision !== revision) {
    throw new Error('課程版本已變更，請重新載入。');
  }
}

function normalizeCourseDraft_(payload) {
  const title = String(payload.title || '').trim();
  const description = String(payload.description || '').trim();
  const videoUrl = String(payload.videoUrl || '').trim();
  const video = videoUrl.match(/^https:\/\/(?:youtu\.be\/|(?:www\.|m\.)?youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|embed\/))([\w-]{11})(?=$|[?&#])/);
  const { watchMinutes, questionCount, passingScore } = payload;
  if (!title || title.length > 200 || description.length > 4000 || !video) {
    throw new Error('請輸入有效的課名、說明與 YouTube 連結。');
  }
  if (!Number.isFinite(watchMinutes) || watchMinutes <= 0 || watchMinutes > 1440 ||
      !Number.isInteger(questionCount) || questionCount < 1 || questionCount > COURSE_QUESTION_LIMIT ||
      !Number.isInteger(passingScore) || passingScore < 0 || passingScore > 100) {
    throw new Error('觀看分鐘、抽題數或及格分數超出範圍。');
  }
  return { title, description, videoUrl: 'https://youtu.be/' + video[1], videoId: video[1],
    watchMinutes, questionCount, passingScore };
}

function updateCourseDraft_(payload, update) {
  const actor = requireCourseAdmin_();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    let sheet = courseDraftSheet_();
    const current = readCourseDrafts_(sheet).get(payload.courseId);
    if (payload.courseId || payload.expectedRevision !== undefined) {
      requireDraftRevision_(current, payload.expectedRevision);
    }
    const next = update(current);
    const metadata = {
      ...(current && current.metadata),
      ...next.metadata,
      courseId: current ? current.metadata.courseId : Utilities.getUuid(),
      revision: current ? current.metadata.revision + 1 : 1,
      updatedBy: actor,
      updatedAt: new Date().toISOString()
    };
    const initialRequired = next.initialRequired ?? current?.initialRequired ?? [];
    const requiredEmails = next.requiredEmails ?? current?.requiredEmails ?? [];
    if (!sheet) sheet = SpreadsheetApp.getActiveSpreadsheet().insertSheet(COURSE_DRAFT_SHEET);
    appendCourseVersion_(sheet, metadata, next.questions, initialRequired, requiredEmails);
    return describeCourseDraft_({ metadata, questions: next.questions, initialRequired, requiredEmails });
  } finally {
    lock.releaseLock();
  }
}

function appendCourseVersion_(sheet, metadata, questions, initialRequired, requiredEmails) {
  const { courseId, revision } = metadata;
  const rows = [[courseId, revision, JSON.stringify(metadata), '']];
  questions.forEach((row) => rows.push([courseId, revision, '', JSON.stringify(row)]));
  const initial = new Set(initialRequired);
  const required = new Set(requiredEmails);
  new Set([...initial, ...required]).forEach((email) => {
    rows.push([courseId, revision, '', JSON.stringify({
      email, initial: initial.has(email), required: required.has(email)
    })]);
  });
  const lastRow = sheet.getLastRow();
  if (!lastRow) rows.unshift(COURSE_DRAFT_HEADERS);
  if (typeof sheet.getMaxRows === 'function') {
    const maxRows = sheet.getMaxRows();
    const extra = lastRow + rows.length - maxRows;
    if (extra > 0) sheet.insertRowsAfter(maxRows, Math.max(100, extra));
  }
  sheet.getRange(lastRow + 1, 1, rows.length, COURSE_DRAFT_HEADERS.length).setValues(rows);
  if (typeof SpreadsheetApp.flush === 'function') SpreadsheetApp.flush();
}

function saveCourseDraft(payload) {
  return updateCourseDraft_(payload, (current) => ({
    metadata: normalizeCourseDraft_(payload),
    questions: current ? current.questions : []
  }));
}

function mergeCourseQuestions_(draft, payload) {
  const headers = SHEET_HEADERS.題庫;
  const summary = { added: 0, updated: 0, retained: draft.questions.length,
    disabled: 0, enabled: 0, missing: 0, errors: [] };
  const rows = typeof payload.csv === 'string' && payload.csv.length <= 2000000
    ? Utilities.parseCsv(payload.csv.replace(/^\uFEFF/, '')) : payload.rows;
  if (!Array.isArray(rows) || rows.length > COURSE_QUESTION_LIMIT + 1 ||
      !Array.isArray(rows[0]) || rows[0].length !== headers.length ||
      headers.some((header, index) => String(rows[0][index] || '').trim() !== header)) {
    summary.errors.push({ row: 1, field: '表頭', message: '請使用既有 15 欄題庫表頭，最多 1000 題。' });
    return { summary, questions: draft.questions };
  }

  const questions = new Map(draft.questions.map((row) => [row[0], row]));
  const seen = new Set();
  rows.slice(1).forEach((input, index) => {
    const issue = (field, message) => summary.errors.push({ row: index + 2, field, message });
    if (!Array.isArray(input) || input.length > headers.length) {
      issue('欄數', '資料列超出題庫欄數。');
      return;
    }
    const row = headers.map((_, column) => String(input[column] ?? '').trim());
    if (row.every((cell) => !cell)) return;
    const id = row[0];
    if (!id || seen.has(id)) {
      issue('題目ID', '題目 ID 必填且同檔不可重複。');
      return;
    }
    seen.add(id);

    const enabled = isEnabledQuestion_(row[1]);
    if (!enabled && !['N', 'NO', 'FALSE', '0', '否'].includes(row[1].toUpperCase())) {
      issue('是否啟用', '請填入是或否。');
      return;
    }
    const type = normalizeQuestionType_(row[4]);
    const optionCodes = ['A', 'B', 'C', 'D', 'E'].filter((_, option) => row[6 + option]);
    const answers = row[11].toUpperCase().split(/[,、\s]+/).filter(Boolean);
    if (enabled && (!type || !row[5] || optionCodes.length < 2 || !answers.length ||
        answers.some((answer) => !optionCodes.includes(answer)) ||
        (type !== '複選' && answers.length !== 1))) {
      issue('題型／題目內容／正確答案', '啟用題須有合法題型、題目、至少兩個選項與有效答案。');
      return;
    }
    if (JSON.stringify(row).length > 30000) {
      issue('欄位長度', '題目內容超過儲存上限。');
      return;
    }
    if (questions.has(id)) {
      summary.updated += 1;
      summary.retained -= 1;
      if (!enabled && isEnabledQuestion_(questions.get(id)[1])) summary.disabled += 1;
    } else {
      summary.added += 1;
    }
    questions.set(id, row);
  });

  const merged = Array.from(questions.values());
  if (merged.length > COURSE_QUESTION_LIMIT) {
    summary.errors.push({ row: 1, field: '題數', message: '合併後題庫最多可有 1000 題。' });
  }
  summary.enabled = merged.filter((row) => isEnabledQuestion_(row[1])).length;
  summary.missing = Math.max(0, draft.metadata.questionCount - summary.enabled);
  return { summary, questions: merged };
}

function previewCourseQuestions(payload) {
  requireCourseAdmin_();
  const draft = readCourseDrafts_(courseDraftSheet_()).get(payload.courseId);
  requireDraftRevision_(draft, payload.expectedRevision);
  return mergeCourseQuestions_(draft, payload).summary;
}

function applyCourseQuestions(payload) {
  return updateCourseDraft_(payload, (draft) => {
    requireDraftRevision_(draft, payload.expectedRevision);
    const { summary, questions } = mergeCourseQuestions_(draft, payload);
    if (summary.errors.length) throw new Error('題庫有錯誤，請先修正預覽所列項目。');
    return { metadata: draft.metadata, questions };
  });
}

function readCourseRoster_() {
  const master = getMasterSpreadsheet_();
  const people = readPersonnelRecords_(getRequiredSheet_(master, STATION_EDITOR_CONFIG.personnelSheetName))
    .filter((person) => person.status !== '離職');
  const assignments = readAssignmentsFromSheet_(getRequiredSheet_(master, STATION_EDITOR_CONFIG.assignmentSheetName));
  const roster = new Map(people.map((person) => [person.email, {
    email: person.email, name: person.name, assignments: []
  }]));
  assignments.forEach(({ email, orgCode, orgName, title }) => {
    const learner = roster.get(email);
    if (learner) learner.assignments.push({ orgCode, orgName, title });
  });
  return Array.from(roster.values()).sort((a, b) => a.email.localeCompare(b.email));
}

function getCourseRosterOptions() {
  requireCourseAdmin_();
  return readCourseRoster_();
}

function selectCourseRoster_(selection) {
  if (selection.mode === 'optional') return [];
  if (selection.mode !== 'all' && selection.mode !== 'selected') {
    throw new Error('請選擇必修名單類型。');
  }
  const people = readCourseRoster_();
  if (selection.mode === 'all') return people;
  const emails = new Set((selection.emails || []).map(normalizeEmail_));
  const units = new Set((selection.unitCodes || []).map(normalizeOrgCode_));
  const titles = new Set(selection.titles || []);
  const selected = people.filter((person) => emails.has(person.email) ||
    person.assignments.some((assignment) => units.has(normalizeOrgCode_(assignment.orgCode)) ||
      titles.has(assignment.title)));
  if (!selected.length) throw new Error('指定條件沒有符合的必修名單。');
  return selected;
}

function previewCourseRoster(payload) {
  requireCourseAdmin_();
  const draft = readCourseDrafts_(courseDraftSheet_()).get(payload.courseId);
  requireDraftRevision_(draft, payload.expectedRevision);
  if (draft.metadata.publishedRevision) {
    throw new Error('課程已發布，請使用名單增減功能。');
  }
  return selectCourseRoster_(payload).map(({ email, name }) => ({ email, name }));
}

function publishCourse(payload) {
  return updateCourseDraft_(payload, (draft) => {
    requireDraftRevision_(draft, payload.expectedRevision);
    const enabled = draft.questions.filter((row) => isEnabledQuestion_(row[1])).length;
    if (enabled < draft.metadata.questionCount) throw new Error('啟用題數不足，未達抽題設定。');
    const metadata = { publishedRevision: draft.metadata.revision + 1, lastAction: 'publish' };
    if (draft.metadata.publishedRevision) return { metadata, questions: draft.questions };
    const requiredEmails = selectCourseRoster_(payload).map((person) => person.email);
    const confirmed = Array.isArray(payload.confirmedEmails) ? [...payload.confirmedEmails].sort() : null;
    if (!confirmed || JSON.stringify(confirmed) !== JSON.stringify([...requiredEmails].sort())) {
      throw new Error('必修名單已變更，請重新預覽確認。');
    }
    return { metadata, questions: draft.questions, initialRequired: requiredEmails, requiredEmails };
  });
}

function adjustCourseRequired(payload) {
  return updateCourseDraft_(payload, (draft) => {
    requireDraftRevision_(draft, payload.expectedRevision);
    if (!draft.metadata.publishedRevision) throw new Error('請先發布課程。');
    const email = normalizeEmail_(payload.email);
    if (!email || typeof payload.required !== 'boolean') throw new Error('請指定學員及調整方式。');
    const required = new Set(draft.requiredEmails);
    if (payload.required) {
      if (!readCourseRoster_().some((person) => person.email === email)) {
        throw new Error('指定學員不在現有訓練名冊。');
      }
      required.add(email);
    } else {
      required.delete(email);
    }
    return {
      metadata: { lastAction: payload.required ? 'required_added' : 'required_removed', changedEmail: email },
      questions: draft.questions,
      requiredEmails: [...required].sort()
    };
  });
}

const COURSE_PROGRESS_SHEET = '逐課觀看進度';
const COURSE_ASSESSMENT_SHEET = '逐課評量紀錄';
const COURSE_VIDEO_SECONDS = 24 * 60 * 60;
const COURSE_PROGRESS_RANGE_CELL_SIZE = 40000;
const COURSE_PROGRESS_HEADERS = [
  '課程ID', '學員信箱', '影片ID', '有效秒數', '最後播放位置', '最後更新時間',
  ...Array.from({ length: 13 }, (_, index) => '已觀看區間 ' + (index + 1))
];
const COURSE_ASSESSMENT_HEADERS = ['課程ID', '學員信箱', '評量ID', '事件', '摘要', '快照'];

function runLearnerCourseRequest_(run) {
  try {
    return run();
  } catch (error) {
    console.error('處理學員課程失敗:', error);
    return { success: false, message: error.message || '無法處理課程，請重試。' };
  }
}

function resolveLearnerCourseIdentity_(payload) {
  const auth = payload && payload.authContext;
  if (auth && auth.isShadowAuth && (!auth.op || !auth.auth)) {
    throw new Error('請重新確認登入身分。');
  }
  const identity = resolveAuthenticatedUser_(payload, LEGACY_LEARNER_COURSE.title);
  if (!identity.email) throw new Error('請先確認登入身分。');
  return identity;
}

function isActiveCourseLearner_(email) {
  const sheet = getRequiredSheet_(getMasterSpreadsheet_(), STATION_EDITOR_CONFIG.personnelSheetName);
  return readPersonnelRecords_(sheet).some((person) => person.email === email && person.status !== '離職');
}

function requirePublishedCourseLearner_(payload, run, write = false) {
  return runLearnerCourseRequest_(() => {
    const identity = resolveLearnerCourseIdentity_(payload);
    if ((identity.isShadowAuth && payload?.courseId !== LEGACY_LEARNER_COURSE.courseId) ||
        (!identity.isShadowAuth && !isActiveCourseLearner_(identity.email))) {
      throw new Error('您沒有此課程的修課資格。');
    }
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const readAndRun = () => {
      const course = readPublishedCourses_(spreadsheet).get(payload?.courseId);
      if (!course) throw new Error('找不到已發布的課程。');
      return run(spreadsheet, course, identity.email);
    };
    return write ? withLearningWriteLock_(readAndRun) : readAndRun();
  });
}

function learningWritesPaused_() {
  return PropertiesService.getScriptProperties().getProperty('COURSE_LEARNING_WRITES_PAUSED') === 'true';
}

function withLearningWriteLock_(run) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (learningWritesPaused_()) throw new Error('學習資料寫入暫停中，請稍後再試。');
    return run();
  } finally {
    lock.releaseLock();
  }
}

function runLegacyCourseWrite_(run) {
  return runLearnerCourseRequest_(() => withLearningWriteLock_(() => {
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    if (spreadsheet.getSheetByName(LEGACY_MIGRATION_SHEET)?.getLastRow() > 1) {
      throw new Error('舊課正在切換或已遷移，請重新載入課程入口。');
    }
    return run();
  }));
}

function readLearningRows_(sheet, width) {
  const count = sheet ? sheet.getLastRow() - 1 : 0;
  return count > 0 ? sheet.getRange(2, 1, count, width).getValues() : [];
}

function courseAssessmentKey_(courseId, email, attemptId) {
  return JSON.stringify([courseId, email, attemptId]);
}

function readCourseLearningData_(spreadsheet, filter = {}) {
  const courses = new Map();
  const assessments = new Map();
  const matches = (courseId, email) =>
    (!filter.courseId || courseId === filter.courseId) && (!filter.email || email === filter.email);

  function learnerState(courseId, email) {
    if (!courses.has(courseId)) courses.set(courseId, new Map());
    const learners = courses.get(courseId);
    if (!learners.has(email)) learners.set(email, { progressByVideo: new Map(), attempts: [] });
    return learners.get(email);
  }

  const progressSheet = spreadsheet.getSheetByName(COURSE_PROGRESS_SHEET);
  readLearningRows_(progressSheet, COURSE_PROGRESS_HEADERS.length).forEach((row, index) => {
    const [courseId, email, videoId, watchedSecondsCount, lastPlaybackPosition, updatedAt, ...ranges] = row;
    if (!courseId || !email || !matches(courseId, email)) return;
    learnerState(courseId, email).progressByVideo.set(videoId, {
      rowNumber: index + 2, watchedSecondsCount, lastPlaybackPosition,
      updatedAt: normalizeIsoTimestamp_(updatedAt),
      watchedRanges: ranges.filter(Boolean).map((cell) => JSON.parse(cell)).join('')
    });
  });

  const assessmentSheet = spreadsheet.getSheetByName(COURSE_ASSESSMENT_SHEET);
  readLearningRows_(assessmentSheet, COURSE_ASSESSMENT_HEADERS.length - 1).forEach((row, index) => {
    const [courseId, email, attemptId, event, raw] = row;
    if (!courseId || !email || !matches(courseId, email)) return;
    if (event === 'started') {
      assessments.set(courseAssessmentKey_(courseId, email, attemptId),
        { courseId, email, rowNumber: index + 2, ...JSON.parse(raw) });
    } else if (event === 'submitted') {
      const result = { attemptId, ...JSON.parse(raw) };
      const attempt = assessments.get(courseAssessmentKey_(courseId, email, attemptId));
      if (attempt) attempt.result = result;
      learnerState(courseId, email).attempts.push(result);
    }
  });
  return { courses, assessments };
}

function describeCourseLearningState_(requiredWatchSeconds, watchedSeconds, attempts) {
  const firstPass = attempts.find((attempt) => attempt.passed);
  return {
    watchedSeconds,
    status: firstPass ? 'completed' : watchedSeconds >= requiredWatchSeconds ? 'assessment_pending' : 'watching',
    ...(firstPass ? { completedAt: firstPass.date } : {}),
    attempts
  };
}

/**
 * Private shared report read. Keys are normalized learner emails. A missing
 * learner has no activity. States supply watchedSeconds, status, attempts,
 * optional completedAt and the internal per-source progressByVideo map.
 */
function readCourseLearningStates_(spreadsheet, course, data) {
  const courseId = course.metadata.courseId;
  const learning = data || readCourseLearningData_(spreadsheet, { courseId });
  const states = new Map();
  const learners = learning.courses.get(courseId);
  learners?.forEach(({ progressByVideo, attempts }, email) => {
    let watchedSeconds = 0;
    progressByVideo.forEach((progress) => { watchedSeconds += progress.watchedSecondsCount; });
    states.set(email, {
      progressByVideo,
      ...describeCourseLearningState_(course.metadata.watchMinutes * 60, watchedSeconds, attempts)
    });
  });
  return states;
}

function readLearnerCourseState_(spreadsheet, course, email) {
  const data = readCourseLearningData_(spreadsheet, { courseId: course.metadata.courseId, email });
  return readCourseLearningStates_(spreadsheet, course, data).get(email);
}

function describeLearnerCourse_(course, email, state) {
  const { courseId, title, description, videoId, revision, watchMinutes, questionCount, passingScore } = course.metadata;
  const requiredWatchSeconds = watchMinutes * 60;
  const learning = state || describeCourseLearningState_(requiredWatchSeconds, 0, []);
  const { watchedSeconds, status, completedAt, attempts } = learning;
  return {
    courseId, title, description, videoId, revision, questionCount, passingScore, requiredWatchSeconds,
    required: course.requiredEmails.includes(email), watchedSeconds, status, attempts,
    ...(completedAt ? { completedAt } : {})
  };
}

function visibleCourseProgress_(progress) {
  if (!progress) return null;
  const { watchedRanges, watchedSecondsCount, lastPlaybackPosition, updatedAt } = progress;
  return { watchedRanges, watchedSecondsCount, lastPlaybackPosition, updatedAt };
}

function getLearnerCourseDetail(payload) {
  return requirePublishedCourseLearner_(payload, (spreadsheet, course, email) => {
    const state = readLearnerCourseState_(spreadsheet, course, email);
    const entry = describeLearnerCourse_(course, email, state);
    const progress = state?.progressByVideo.get(entry.videoId);
    return { success: true, ...entry, progress: visibleCourseProgress_(progress) };
  });
}

function parseCourseWatchRanges_(raw) {
  if (typeof raw !== 'string' || raw.length > COURSE_VIDEO_SECONDS * 12) {
    throw new Error('觀看區間格式不正確。');
  }
  if (!raw) return [];
  return raw.split('|').map((part) => {
    if (!/^\d{1,5}-\d{1,5}$/.test(part)) throw new Error('觀看區間格式不正確。');
    const [start, end] = part.split('-').map(Number);
    if (end < start || end >= COURSE_VIDEO_SECONDS) throw new Error('觀看區間超出範圍。');
    return [start, end];
  });
}

function mergeCourseWatchRanges_(left, right) {
  const ranges = [...parseCourseWatchRanges_(left), ...parseCourseWatchRanges_(right)]
    .sort((a, b) => a[0] - b[0]);
  const union = [];
  ranges.forEach(([start, end]) => {
    const previous = union[union.length - 1];
    if (previous && start <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], end);
    } else {
      union.push([start, end]);
    }
  });
  return {
    watchedRanges: union.map(([start, end]) => start + '-' + end).join('|'),
    watchedSecondsCount: union.reduce((count, [start, end]) => count + end - start + 1, 0)
  };
}

function writeCourseLearningRows_(spreadsheet, name, headers, rows, rowNumber, textColumn) {
  const sheet = spreadsheet.getSheetByName(name) || spreadsheet.insertSheet(name);
  const lastRow = sheet.getLastRow();
  if (!lastRow) rows.unshift(headers);
  const start = rowNumber || lastRow + 1;
  const end = start + rows.length - 1;
  const maxRows = sheet.getMaxRows();
  if (end > maxRows) sheet.insertRowsAfter(maxRows, Math.max(100, end - maxRows));
  if (textColumn) sheet.getRange(start, textColumn, rows.length, 1).setNumberFormat('@');
  sheet.getRange(start, 1, rows.length, headers.length).setValues(rows);
  SpreadsheetApp.flush();
}

function encodeCourseProgressRow_(courseId, email, videoId, progress) {
  // Even alternating watched seconds over 24 hours fit 13 cells below the Sheets cell limit.
  const cells = COURSE_PROGRESS_HEADERS.slice(6).map((_, index) => {
    const offset = index * COURSE_PROGRESS_RANGE_CELL_SIZE;
    const chunk = progress.watchedRanges.slice(offset, offset + COURSE_PROGRESS_RANGE_CELL_SIZE);
    return chunk ? JSON.stringify(chunk) : '';
  });
  return [courseId, normalizeEmail_(email), videoId, progress.watchedSecondsCount, progress.lastPlaybackPosition,
    progress.updatedAt, ...cells];
}

function syncLearnerCourseProgress(payload) {
  return requirePublishedCourseLearner_(payload, (spreadsheet, course, email) => {
    const { courseId, revision, videoId } = course.metadata;
    if (revision !== payload.revision || videoId !== payload.videoId) {
      throw new Error('課程版本已變更，請返回課程清單重新載入。');
    }
    const state = readLearnerCourseState_(spreadsheet, course, email);
    const existing = state?.progressByVideo.get(videoId);
    const watchedSeconds = state?.watchedSeconds || 0;
    if (state?.status === 'completed') {
      return { success: true, watchedSeconds, progress: visibleCourseProgress_(existing) };
    }
    const position = payload.lastPlaybackPosition;
    if (!Number.isFinite(position) || position < 0 || position > COURSE_VIDEO_SECONDS) {
      throw new Error('最後播放位置超出範圍。');
    }
    const now = new Date().toISOString();
    const timestamp = normalizeIsoTimestamp_(payload.updatedAt) || now;
    const updatedAt = timestamp <= now ? timestamp : now;
    const positionIsNew = !existing || compareIsoTimestamps_(updatedAt, existing.updatedAt) >= 0;
    const merged = mergeCourseWatchRanges_(existing?.watchedRanges || '', payload.watchedRanges);
    const progress = {
      ...merged,
      watchedSecondsCount: Math.max(merged.watchedSecondsCount, existing?.watchedSecondsCount || 0),
      lastPlaybackPosition: positionIsNew ? position : existing.lastPlaybackPosition,
      updatedAt: positionIsNew ? updatedAt : existing.updatedAt
    };
    const row = encodeCourseProgressRow_(courseId, email, videoId, progress);
    writeCourseLearningRows_(spreadsheet, COURSE_PROGRESS_SHEET, COURSE_PROGRESS_HEADERS, [row], existing?.rowNumber);
    return { success: true,
      watchedSeconds: watchedSeconds - (existing?.watchedSecondsCount || 0) + progress.watchedSecondsCount,
      progress };
  }, true);
}

function toPublishedCourseQuestion_(row) {
  return {
    questionId: row[0], topic: row[3], type: normalizeQuestionType_(row[4]), prompt: row[5],
    options: ['A', 'B', 'C', 'D', 'E'].map((code, i) => ({ code, text: row[i + 6] })).filter((option) => option.text),
    answerCodes: normalizeAnswerCodes_(row[11]), explanation: row[12], source: row[13]
  };
}

function startLearnerCourseAssessment(payload) {
  return requirePublishedCourseLearner_(payload, (spreadsheet, course, email) => {
    const { courseId, title, revision, questionCount, passingScore } = course.metadata;
    const state = readLearnerCourseState_(spreadsheet, course, email);
    if (state?.status === 'completed') throw new Error('您已完成這門課程。');
    if (state?.status !== 'assessment_pending') throw new Error('請先達到課程觀看門檻。');
    if (payload.revision !== undefined && payload.revision !== revision) {
      throw new Error('課程版本已變更，請返回課程清單重新載入。');
    }
    const questions = selectQuestions_(course.questions.filter((row) => isEnabledQuestion_(row[1]))
      .map(toPublishedCourseQuestion_), questionCount);
    if (questions.length !== questionCount) throw new Error('已發布的課程題庫未達抽題數。');
    const attemptId = Utilities.getUuid();
    const metadata = { title, revision, questionCount, passingScore,
      expiresAt: new Date(Date.now() + QUIZ_CONFIG.cacheSeconds * 1000).toISOString() };
    const rows = [[courseId, email, attemptId, 'started', JSON.stringify(metadata), '']];
    questions.forEach((question) => rows.push([courseId, email, attemptId, 'question', '', JSON.stringify(question)]));
    writeCourseLearningRows_(spreadsheet, COURSE_ASSESSMENT_SHEET, COURSE_ASSESSMENT_HEADERS, rows);
    return { success: true, attemptId, questionCount, passingScore, questions: questions.map(toQuestionPayload_) };
  }, true);
}

function gradeLearnerCourseAssessment_(attempt, questions, answers) {
  if (!Array.isArray(answers) || answers.length !== attempt.questionCount) {
    throw new Error('請完整填寫本次評量。');
  }
  const answerMap = new Map(answers.map((answer) => {
    if (!Array.isArray(answer?.selectedAnswers) ||
        answer.selectedAnswers.some((code) => typeof code !== 'string' || !/^[A-E]$/.test(code))) {
      throw new Error('請確認每題作答皆有效。');
    }
    return [answer.questionId, [...new Set(answer.selectedAnswers)].sort()];
  }));
  let correct = 0;
  const snapshot = questions.map((question) => {
    const selected = answerMap.get(question.questionId);
    if (!selected?.length || (question.type !== '複選' && selected.length !== 1) ||
        selected.some((code) => !question.options.some((option) => option.code === code))) {
      throw new Error('請確認每題作答皆有效。');
    }
    if (arraysEqual_(selected, question.answerCodes)) correct += 1;
    return selected;
  });
  const score = Math.round(correct * 100 / attempt.questionCount);
  const passed = correct * 100 >= attempt.passingScore * attempt.questionCount;
  return { score, passed, snapshot };
}

function submitLearnerCourseAssessment(payload) {
  return requirePublishedCourseLearner_(payload, (spreadsheet, course, email) => {
    const { courseId, revision } = course.metadata;
    const data = readCourseLearningData_(spreadsheet, { courseId, email });
    const attempt = data.assessments.get(courseAssessmentKey_(courseId, email, payload.attemptId));
    if (!attempt || attempt.courseId !== courseId || attempt.email !== email) {
      throw new Error('找不到本次評量，請重新取得題目。');
    }
    const response = (result) => ({
      success: true, score: result.score, isPassed: result.passed, passingScore: result.passingScore
    });
    if (attempt.result) return response(attempt.result);
    if (attempt.revision !== revision) throw new Error('課程版本已變更，請返回課程清單重新取得評量。');
    if (attempt.expiresAt <= new Date().toISOString()) throw new Error('本次評量已逾時，請重新取得題目。');
    const state = readCourseLearningStates_(spreadsheet, course, data).get(email);
    if (state?.status === 'completed') throw new Error('您已完成這門課程。');
    if (state?.status !== 'assessment_pending') throw new Error('請先達到課程觀看門檻。');
    const assessmentSheet = spreadsheet.getSheetByName(COURSE_ASSESSMENT_SHEET);
    const questions = assessmentSheet
      .getRange(attempt.rowNumber + 1, 1, attempt.questionCount, COURSE_ASSESSMENT_HEADERS.length)
      .getValues().map(([storedCourse, storedEmail, storedAttempt, event, , snapshot]) => {
        if (storedCourse !== courseId || storedEmail !== email || storedAttempt !== payload.attemptId || event !== 'question') {
          throw new Error('本次評量的題目紀錄不完整，請重新取得題目。');
        }
        return JSON.parse(snapshot);
      });
    const { score, passed, snapshot } = gradeLearnerCourseAssessment_(attempt, questions, payload.answers);
    const result = { date: new Date().toISOString(), score, passed, passingScore: attempt.passingScore, revision };
    writeCourseLearningRows_(spreadsheet, COURSE_ASSESSMENT_SHEET, COURSE_ASSESSMENT_HEADERS, [[
      courseId, email, payload.attemptId, 'submitted', JSON.stringify(result), JSON.stringify(snapshot)
    ]]);
    return response(result);
  }, true);
}

function readLegacyMigrationSource_(spreadsheet, name, requiredColumns) {
  const sheet = spreadsheet.getSheetByName(name);
  const count = sheet?.getLastRow();
  if (!count) return [];
  const range = sheet.getRange(1, 1, count, sheet.getLastColumn());
  const raw = range.getValues();
  const display = range.getDisplayValues();
  const headers = display[0].map((cell) => cell.trim());
  const columns = SHEET_HEADERS[name].map((header) => headers.indexOf(header));
  if (columns.slice(0, requiredColumns).some((column) => column < 0)) {
    throw new Error('「' + name + '」缺少遷移所需的表頭。');
  }
  return display.slice(1).flatMap((cells, offset) => {
    const values = columns.map((column) => cells[column]?.trim() ?? '');
    if (!values.some(Boolean)) return [];
    return [{ row: offset + 2, values, raw: columns.map((column) => raw[offset + 1][column] ?? '') }];
  });
}

function requireLegacyMigrationList_(values) {
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) {
    throw new Error('請提供已核對的舊課名與必修名單。');
  }
  return values;
}

function countLegacyMigrationKeys_(keys) {
  const counts = new Map();
  keys.filter(Boolean).forEach((key) => counts.set(key, (counts.get(key) || 0) + 1));
  return counts;
}

function buildLegacyMigrationQuestions_(source, log) {
  const ids = source.map(({ row, values }) => values[0] || 'ROW-' + row);
  const counts = countLegacyMigrationKeys_(ids);
  const rows = source.map(({ row, values }, index) => {
    const id = ids[index];
    if (counts.get(id) > 1) {
      log('題庫', row, '題目 ID 重複。');
      return [];
    }
    const question = [...values];
    question[0] = id;
    question[1] = question[1] || '否';
    question[11] = normalizeAnswerCodes_(question[11]).join(',');
    return question;
  });
  const draft = { metadata: QUIZ_CONFIG, questions: [] };
  const { summary, questions } = mergeCourseQuestions_(draft, { rows: [SHEET_HEADERS.題庫, ...rows] });
  const errors = new Map(summary.errors.map(({ row, message }) => [row - 2, message]));
  if (errors.has(-1)) throw new Error(errors.get(-1));
  rows.forEach((row, index) => {
    if (row.length) log('題庫', source[index].row, errors.get(index) || '', { questionId: row[0] });
  });
  return { questions, enabled: summary.enabled };
}

function readLegacyMigrationAttempts_(source, titles, log) {
  const { trainingRecordSheetName: sheet } = QUIZ_CONFIG;
  const counts = countLegacyMigrationKeys_(source.map(({ values }) => values[6]));
  const attempts = [];
  const batches = new Map();
  const firstPasses = new Set();
  source.forEach(({ row, values, raw }) => {
    const [dateText, , user, title, scoreText, result, batchId, count, threshold] = values;
    const email = normalizeEmail_(user);
    const dateMs = parseTrainingImportTaipeiTimestampMs_(raw[0]) || parseTrainingImportTaipeiTimestampMs_(dateText);
    const score = Number(raw[4]);
    if (batchId && counts.get(batchId) > 1) return log(sheet, row, '測驗批次 ID 重複。');
    if (!titles.has(title)) return log(sheet, row, '課程名稱未經核對。');
    if (!email || !dateMs || !scoreText || !Number.isFinite(score) || score < 0 || score > 100 ||
        !['通過', '未通過'].includes(result)) {
      return log(sheet, row, '學員、日期、分數或測驗結果無法辨識。');
    }
    const date = new Date(dateMs).toISOString();
    const passed = result === '通過';
    const firstPass = passed && !firstPasses.has(email);
    if (passed) firstPasses.add(email);
    let attemptId = batchId;
    if (!batchId || batchId.startsWith('=')) {
      attemptId = 'legacy:row-' + row;
      while (counts.has(attemptId)) attemptId = 'legacy:' + attemptId;
    }
    const originalThreshold = threshold === '' ? null : Number(threshold);
    const passingScore = Number.isInteger(originalThreshold) && originalThreshold >= 0 && originalThreshold <= 100
      ? originalThreshold : QUIZ_CONFIG.passingScore;
    const summary = { date, score, passed, passingScore, revision: 1 };
    const attempt = { attemptId, batchId, row, email, summary };
    attempts.push(attempt);
    if (batchId) batches.set(batchId, attempt);
    log(sheet, row, '', { email, title, batchId, attemptId, date, score, result, firstPass, questionCount: count, passingThreshold: threshold });
  });
  return { attempts, batches, firstPasses };
}

function linkLegacyMigrationAnswers_(source, titles, batches, log) {
  const { answerRecordSheetName: sheet } = QUIZ_CONFIG;
  const answerKey = (values) => JSON.stringify([values[1], values[5]]);
  const counts = countLegacyMigrationKeys_(source.map(({ values }) => answerKey(values)));
  source.forEach(({ row, values }) => {
    const [, batchId, , user, title, order, questionId] = values;
    const attempt = batches.get(batchId);
    if (!attempt) return log(sheet, row, '找不到唯一對應的訓練批次。');
    if (!titles.has(title) || attempt.email !== normalizeEmail_(user)) {
      return log(sheet, row, '答題的課名或學員與訓練批次不一致。');
    }
    if (!order || !questionId || counts.get(answerKey(values)) > 1) {
      return log(sheet, row, '題目序號或題目 ID 空白，或同批次題目序號重複。');
    }
    log(sheet, row, '', { batchId, trainingRow: attempt.row, order, questionId });
  });
}

function readLegacyMigrationProgress_(source, titles, log) {
  const { progressSheetName: sheet } = QUIZ_CONFIG;
  const { videoId } = LEGACY_LEARNER_COURSE;
  const counts = countLegacyMigrationKeys_(source.filter(({ values }) => values[2] === videoId)
    .map(({ values }) => normalizeEmail_(values[0])));
  const progress = [];
  source.forEach(({ row, values, raw }) => {
    const [user, title, sourceId, ranges, seconds, position, updatedText] = values;
    const email = normalizeEmail_(user);
    if (sourceId !== videoId || !titles.has(title)) return log(sheet, row, '課程名稱或影片 ID 未經核對。');
    if (!email || counts.get(email) > 1) return log(sheet, row, '學員空白或同一學員及影片有多筆進度。');

    const watchedSecondsCount = Number(seconds);
    const lastPlaybackPosition = Number(position);
    const updatedAtMs = parseTrainingImportTaipeiTimestampMs_(raw[6]) ||
      parseTrainingImportTaipeiTimestampMs_(updatedText);
    if (!Number.isInteger(watchedSecondsCount) || watchedSecondsCount < 0 ||
        watchedSecondsCount > COURSE_VIDEO_SECONDS || !Number.isFinite(lastPlaybackPosition) ||
        lastPlaybackPosition < 0 || lastPlaybackPosition > COURSE_VIDEO_SECONDS ||
        (updatedText && !updatedAtMs)) {
      return log(sheet, row, '觀看秒數、播放位置或更新時間無法辨識。');
    }
    let interval;
    try {
      interval = mergeCourseWatchRanges_('', ranges);
    } catch (_) {
      return log(sheet, row, '已觀看區間格式不正確。');
    }
    if (ranges && interval.watchedSecondsCount !== watchedSecondsCount) {
      return log(sheet, row, '已觀看區間與原有有效秒數不一致。');
    }
    progress.push({ email, watchedRanges: interval.watchedRanges, watchedSecondsCount, lastPlaybackPosition,
      updatedAt: updatedAtMs ? new Date(updatedAtMs).toISOString() : '' });
    const needsReview = !ranges && watchedSecondsCount > 0;
    log(sheet, row, needsReview ? '保留原有有效秒數。缺少觀看區間，續看時須核對是否重疊。' : '',
      { email, title, videoId, watchedSecondsCount, lastPlaybackPosition });
  });
  return progress;
}

function buildLegacyMigrationPlan_(spreadsheet, payload) {
  const course = LEGACY_LEARNER_COURSE;
  const titleAliases = [...new Set(requireLegacyMigrationList_(payload?.titleAliases)
    .map((title) => title.trim()).filter((title) => title && title !== course.title))].sort();
  const titles = new Set([course.title, ...titleAliases]);
  const rosterEmails = [...new Set(requireLegacyMigrationList_(payload?.requiredEmails)
    .map(normalizeEmail_).filter(Boolean))].sort();
  const activeRoster = rosterEmails.length ? readCourseRoster_() : [];
  const rosterByEmail = new Map(activeRoster.map(({ email, name }) => [email, { email, name }]));
  if (rosterEmails.some((email) => !rosterByEmail.has(email))) {
    throw new Error('有必修信箱不在目前訓練名冊，請重新核對。');
  }
  const roster = rosterEmails.map((email) => rosterByEmail.get(email));
  const sources = Object.fromEntries(Object.entries({ 題庫: 15, 訓練紀錄: 6, 答題紀錄: 7, 觀看進度: 5 })
    .map(([name, columns]) => [name, readLegacyMigrationSource_(spreadsheet, name, columns)]));
  const mappings = [];
  const issues = [];
  const mapped = { 題庫: 0, 訓練紀錄: 0, 答題紀錄: 0, 觀看進度: 0 };
  const log = (sheet, row, reason, details) => {
    if (reason) issues.push({ sheet, row, reason });
    if (!reason || details) mapped[sheet] += 1;
    mappings.push({ sheet, row, reason, details });
  };
  const { questions, enabled } = buildLegacyMigrationQuestions_(sources.題庫, log);
  const { attempts, batches, firstPasses } = readLegacyMigrationAttempts_(sources.訓練紀錄, titles, log);
  linkLegacyMigrationAnswers_(sources.答題紀錄, titles, batches, log);
  const progress = readLegacyMigrationProgress_(sources.觀看進度, titles, log);
  const cohorts = { completed: firstPasses.size, assessmentPending: 0, watching: 0 };
  progress.filter(({ email }) => !firstPasses.has(email)).forEach(({ watchedSecondsCount }) => {
    if (watchedSecondsCount >= course.requiredWatchSeconds) cohorts.assessmentPending += 1;
    else if (watchedSecondsCount > 0) cohorts.watching += 1;
  });
  const previewHash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    JSON.stringify([course, titleAliases, roster, sources, questions, mappings]), Utilities.Charset.UTF_8)
    .map((byte) => ((byte + 256) % 256).toString(16).padStart(2, '0')).join('');
  const preview = { ...course, previewHash, titleAliases, roster, enabled, cohorts, mapped, issues,
    canApply: enabled >= QUIZ_CONFIG.questionCount };
  return { preview, questions, attempts, progress, mappings };
}

const LEGACY_MIGRATION_SHEET = '舊課遷移對帳';
const LEGACY_MIGRATION_HEADERS = ['課程ID', '來源工作表', '來源列號', '映射結果', '對帳內容'];

function readLegacyMigrationCheckpoint_(spreadsheet) {
  const sheet = spreadsheet.getSheetByName(LEGACY_MIGRATION_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return '';
  const [[courseId, , , status, summary]] = sheet.getRange(2, 1, 1, LEGACY_MIGRATION_HEADERS.length).getValues();
  if (courseId !== LEGACY_LEARNER_COURSE.courseId || status !== '遷移預覽') {
    throw new Error('舊課遷移對帳表的進度紀錄不符，請先核對。');
  }
  const hash = JSON.parse(summary).legacyMigrationHash;
  if (!hash) throw new Error('舊課遷移對帳表缺少進度紀錄，請先核對。');
  return hash;
}

function getMigratedLegacyCourse_(spreadsheet) {
  if (!spreadsheet || !spreadsheet.getSheetByName(LEGACY_MIGRATION_SHEET)) return null;
  const published = readPublishedCourses_(spreadsheet).get(LEGACY_LEARNER_COURSE.courseId);
  return published?.metadata.legacyMigrationHash ? published : null;
}

function previewLegacyCourseMigration(payload) {
  requireCourseAdmin_();
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const { courseId } = LEGACY_LEARNER_COURSE;
  if (getMigratedLegacyCourse_(spreadsheet)) return { courseId, migrationStatus: 'published' };
  const { preview } = buildLegacyMigrationPlan_(spreadsheet, payload);
  const stagedHash = readLegacyMigrationCheckpoint_(spreadsheet);
  const migrationStatus = !stagedHash ? 'ready' : stagedHash === preview.previewHash ? 'staged' : 'recovery_required';
  const writesPaused = learningWritesPaused_();
  return { ...preview, migrationStatus, writesPaused,
    canApply: preview.canApply && writesPaused && migrationStatus !== 'recovery_required' };
}

function stageLegacyMigrationRows_(spreadsheet, name, headers, expected, textColumn) {
  const { courseId } = LEGACY_LEARNER_COURSE;
  const read = () => {
    const sheet = spreadsheet.getSheetByName(name);
    if (sheet?.getLastRow()) {
      const [actualHeaders] = sheet.getRange(1, 1, 1, headers.length).getDisplayValues();
      if (headers.some((header, index) => actualHeaders[index] !== header)) {
        throw new Error('「' + name + '」表頭不符，請先核對。');
      }
    }
    return readLearningRows_(sheet, headers.length).filter((row) => row[0] === courseId);
  };
  let staged = read();
  if (!staged.length && expected.length) {
    writeCourseLearningRows_(spreadsheet, name, headers, [...expected], undefined, textColumn);
    staged = read();
  }
  if (JSON.stringify(staged) !== JSON.stringify(expected)) {
    throw new Error('「' + name + '」已有不同的舊課紀錄，請先核對中斷的遷移。');
  }
}

function applyLegacyCourseMigration(payload) {
  const actor = requireCourseAdmin_();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const { courseId, title, videoId, requiredWatchSeconds } = LEGACY_LEARNER_COURSE;
    const currentSheet = spreadsheet.getSheetByName(COURSE_DRAFT_SHEET);
    const existing = readCourseDrafts_(currentSheet).get(courseId);
    if (existing) {
      if (!existing.metadata.legacyMigrationHash || !existing.metadata.publishedRevision) {
        throw new Error('此課程 ID 已有其他版本。');
      }
      if (existing.metadata.legacyMigrationHash !== payload?.previewHash) {
        throw new Error('舊課已完成遷移，請查閱對帳表。');
      }
      return { courseId, alreadyApplied: true };
    }
    const { preview, questions, attempts, progress, mappings } = buildLegacyMigrationPlan_(spreadsheet, payload);
    if (preview.previewHash !== payload?.previewHash) {
      throw new Error('來源或名單已變更，請重新預覽。');
    }
    const stagedHash = readLegacyMigrationCheckpoint_(spreadsheet);
    if (stagedHash && stagedHash !== preview.previewHash) {
      throw new Error('已暫存的遷移與目前預覽不符，請依對帳表核對後再繼續。');
    }
    if (!preview.canApply) throw new Error('舊題庫的有效題數不足。');
    if (payload.confirmedRoster !== true) throw new Error('請確認舊課必修名單。');
    if (preview.issues.length && payload.acknowledgedIssues !== true) {
      throw new Error('請確認待確認列的對帳處理方式。');
    }

    if (!learningWritesPaused_()) throw new Error('請先暫停學習資料寫入，再執行遷移。');

    const revision = 1;
    const legacyMigrationHash = preview.previewHash;
    const metadata = {
      ...normalizeCourseDraft_({
        title, videoUrl: 'https://youtu.be/' + videoId,
        watchMinutes: requiredWatchSeconds / 60, questionCount: QUIZ_CONFIG.questionCount,
        passingScore: QUIZ_CONFIG.passingScore
      }),
      courseId, revision, publishedRevision: revision, lastAction: 'legacy_migration',
      updatedBy: actor, updatedAt: new Date().toISOString(), legacyMigrationHash
    };
    const requiredEmails = preview.roster.map(({ email }) => email);
    const auditSummary = { legacyMigrationHash, titleAliases: preview.titleAliases,
      mapped: preview.mapped, cohorts: preview.cohorts, issues: preview.issues.length };
    const auditRows = [[courseId, '', '', '遷移預覽', JSON.stringify(auditSummary)]];
    mappings.forEach(({ sheet, row, reason, details }) =>
      auditRows.push([courseId, sheet, row, reason ? '待確認' : '已映射',
        JSON.stringify(reason ? { reason, ...(details || {}) } : details)]));
    stageLegacyMigrationRows_(spreadsheet, LEGACY_MIGRATION_SHEET, LEGACY_MIGRATION_HEADERS, auditRows);
    stageLegacyMigrationRows_(spreadsheet, COURSE_PROGRESS_SHEET, COURSE_PROGRESS_HEADERS,
      progress.map((row) => encodeCourseProgressRow_(courseId, row.email, videoId, row)));
    stageLegacyMigrationRows_(spreadsheet, COURSE_ASSESSMENT_SHEET, COURSE_ASSESSMENT_HEADERS,
      attempts.map(({ attemptId, batchId, row, email, summary }) => [
        courseId, email, attemptId, 'submitted', JSON.stringify(summary),
        JSON.stringify({ legacyBatchId: batchId, trainingRow: row })
      ]), 3);
    const courseSheet = currentSheet || spreadsheet.insertSheet(COURSE_DRAFT_SHEET);
    appendCourseVersion_(courseSheet, metadata, questions, requiredEmails, requiredEmails);
    return { courseId, alreadyApplied: false };
  } finally {
    lock.releaseLock();
  }
}
