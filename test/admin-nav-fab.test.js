const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const codeSource = fs.readFileSync('code.js', 'utf8');
const syntheticBaseUrl = 'https://script.google.com/macros/s/SYNTHETIC_DEPLOYMENT_ID/exec';
const adminEmail = 'admin@example.test';
const courseAdminEmail = 'course-admin@example.test';
const learnerEmail = 'learner@example.test';

// 跨 VM realm 比較時同時驗證回傳物件符合 GAS 純 JSON 序列化契約
function toPlainJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function createGasContext(options = {}) {
  const {
    viewerEmail = '',
    allowedEmails = adminEmail,
    courseAdminEmails = '',
    serviceUrl = syntheticBaseUrl,
    throwOnSession = false,
    throwOnServiceUrl = false,
    includeProcess = false
  } = options;

  const templateCalls = [];
  const htmlOutputCalls = [];

  const createOutput = (content = '') => ({
    content,
    title: '',
    metaTags: [],
    xFrameOptionsMode: null,
    setTitle(title) {
      this.title = title;
      return this;
    },
    addMetaTag(name, value) {
      this.metaTags.push({ name, value });
      return this;
    },
    setXFrameOptionsMode(mode) {
      this.xFrameOptionsMode = mode;
      return this;
    },
    getContent() {
      return this.content;
    }
  });

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Session: {
      getActiveUser() {
        if (throwOnSession) {
          throw new Error('synthetic session error');
        }
        return {
          getEmail() {
            return viewerEmail;
          }
        };
      }
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty(key) {
            if (key === 'DASHBOARD_ALLOWED_EMAILS') {
              return allowedEmails;
            }
            if (key === 'COURSE_ADMIN_EMAILS') {
              return courseAdminEmails;
            }
            return '';
          }
        };
      }
    },
    ScriptApp: {
      getService() {
        if (throwOnServiceUrl) {
          throw new Error('synthetic script url error');
        }
        return {
          getUrl() {
            return serviceUrl;
          }
        };
      }
    },
    HtmlService: {
      XFrameOptionsMode: { ALLOWALL: 'ALLOWALL' },
      createTemplateFromFile(filename) {
        templateCalls.push(filename);
        return {
          evaluate() {
            return createOutput('template:' + filename);
          }
        };
      },
      createHtmlOutputFromFile(filename) {
        htmlOutputCalls.push(filename);
        return createOutput('static:' + filename);
      },
      createHtmlOutput(content) {
        return createOutput(content);
      }
    }
  };

  if (includeProcess) {
    sandbox.process = { env: {} };
  }

  const context = vm.createContext(sandbox);
  vm.runInContext(codeSource, context);
  return { context, templateCalls, htmlOutputCalls };
}

function createMockElement(tagName, id = '') {
  const listeners = new Map();
  const attributes = new Map();
  const classes = new Set();
  const children = [];

  const element = {
    tagName: String(tagName || 'DIV').toUpperCase(),
    id,
    hidden: false,
    textContent: '',
    dataset: {},
    parentNode: null,
    focused: false,
    children,
    classList: {
      add(...names) {
        names.forEach((name) => classes.add(name));
      },
      remove(...names) {
        names.forEach((name) => classes.delete(name));
      },
      contains(name) {
        return classes.has(name);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) {
          classes.add(name);
          return true;
        }
        classes.delete(name);
        return false;
      }
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(value) {
      classes.clear();
      String(value || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((name) => classes.add(name));
    },
    setAttribute(name, value) {
      const str = String(value);
      attributes.set(name, str);
      if (name === 'id') this.id = str;
      if (name === 'class') this.className = str;
      if (name === 'hidden') this.hidden = true;
      if (name.startsWith('data-')) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = str;
      }
    },
    getAttribute(name) {
      if (name === 'id') return this.id || null;
      return attributes.has(name) ? attributes.get(name) : null;
    },
    removeAttribute(name) {
      attributes.delete(name);
      if (name === 'hidden') this.hidden = false;
    },
    appendChild(child) {
      child.parentNode = this;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) {
        children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    replaceChildren(...nextChildren) {
      children.forEach((child) => {
        child.parentNode = null;
      });
      children.length = 0;
      nextChildren.forEach((child) => this.appendChild(child));
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return children.some((child) => child.contains(target));
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    dispatchEvent(event) {
      const evt = Object.assign(
        {
          target: this,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            this._stopped = true;
          }
        },
        event
      );
      const handlers = listeners.get(evt.type) || [];
      handlers.forEach((handler) => handler.call(this, evt));
      return evt;
    },
    focus() {
      this.focused = true;
    },
    querySelectorAll(selector) {
      const matched = [];
      const visit = (node) => {
        node.children.forEach((child) => {
          if (selector === 'a' && child.tagName === 'A') matched.push(child);
          else if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) matched.push(child);
          visit(child);
        });
      };
      visit(this);
      return matched;
    }
  };

  Object.defineProperty(element, 'innerHTML', {
    get() {
      return '';
    },
    set(value) {
      if (value !== '') {
        throw new Error('Unexpected innerHTML assignment with non-empty content');
      }
      element.replaceChildren();
    }
  });

  return element;
}

function mountFabHarness(options = {}) {
  const {
    currentPage = 'index',
    appAuth = undefined,
    hasGoogleScript = true,
    readyState = 'loading'
  } = options;

  const fabHtml = fs.readFileSync('Admin_Nav_Fab.html', 'utf8');
  const scriptMatches = Array.from(
    fabHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g),
    (match) => match[1]
  );
  assert.ok(scriptMatches.length > 0, 'Admin_Nav_Fab.html should include an inline script');

  const root = createMockElement('div', 'admin-nav-fab');
  root.hidden = true;
  root.setAttribute('hidden', '');

  const menu = createMockElement('div', 'admin-nav-fab-menu');
  menu.hidden = true;
  menu.setAttribute('hidden', '');

  const toggle = createMockElement('button', 'admin-nav-fab-toggle');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'admin-nav-fab-menu');
  toggle.setAttribute('aria-label', '開啟管理員頁面切換選單');

  root.appendChild(menu);
  root.appendChild(toggle);

  const body = createMockElement('body');
  if (currentPage) {
    body.setAttribute('data-admin-nav-page', currentPage);
  }
  const outsideNode = createMockElement('div', 'outside-area');
  body.appendChild(outsideNode);
  body.appendChild(root);

  const byId = new Map([
    ['admin-nav-fab', root],
    ['admin-nav-fab-menu', menu],
    ['admin-nav-fab-toggle', toggle],
    ['outside-area', outsideNode]
  ]);

  const docListeners = new Map();
  const document = {
    readyState,
    body,
    getElementById(id) {
      return byId.get(id) || null;
    },
    createElement(tagName) {
      return createMockElement(tagName);
    },
    addEventListener(type, handler) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(handler);
    },
    dispatchEvent(event) {
      const evt = Object.assign(
        {
          target: outsideNode,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          }
        },
        event
      );
      const handlers = docListeners.get(evt.type) || [];
      handlers.forEach((handler) => handler.call(document, evt));
      return evt;
    }
  };

  const rpcCalls = [];
  const openCalls = [];
  const google = hasGoogleScript
    ? {
        script: {
          get run() {
            const callbacks = { success: null, failure: null };
            const runner = new Proxy(
              {},
              {
                get(_, key) {
                  if (key === 'withSuccessHandler') {
                    return (fn) => {
                      callbacks.success = fn;
                      return runner;
                    };
                  }
                  if (key === 'withFailureHandler') {
                    return (fn) => {
                      callbacks.failure = fn;
                      return runner;
                    };
                  }
                  return (...args) => {
                    rpcCalls.push({
                      name: key,
                      args,
                      resolve(value) {
                        if (callbacks.success) callbacks.success(value);
                      },
                      reject(err) {
                        if (callbacks.failure) callbacks.failure(err);
                      }
                    });
                  };
                }
              }
            );
            return runner;
          }
        }
      }
    : undefined;

  const windowObj = {
    APP_AUTH: appAuth,
    open(url, target) {
      openCalls.push({ url, target });
      return null;
    }
  };

  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    document,
    window: windowObj,
    google
  });

  vm.runInContext(scriptMatches.join('\n'), context);

  return {
    root,
    menu,
    toggle,
    outsideNode,
    document,
    rpcCalls,
    openCalls,
    fireDomContentLoaded() {
      document.readyState = 'interactive';
      document.dispatchEvent({ type: 'DOMContentLoaded' });
    }
  };
}

// ==========================================
// 1. 後端純函式與 RPC 契約測試
// ==========================================

test('buildAdminNavigationConfig_ returns index, stats, and mention links without course-admin for DASHBOARD_ALLOWED_EMAILS only', () => {
  const { context } = createGasContext({
    allowedEmails: adminEmail,
    courseAdminEmails: courseAdminEmail
  });
  const result = toPlainJson(
    context.buildAdminNavigationConfig_(
      '  ADMIN@EXAMPLE.TEST  ',
      syntheticBaseUrl + '?page=index#top'
    )
  );

  assert.equal(result.canAccessAdminNav, true);
  assert.equal(result.webAppUrl, syntheticBaseUrl);
  assert.equal(result.items.length, 3);
  assert.deepEqual(
    result.items.map((item) => ({ id: item.id, page: item.page, url: item.url })),
    [
      { id: 'index', page: 'index', url: syntheticBaseUrl },
      { id: 'stats', page: 'stats', url: syntheticBaseUrl + '?page=stats' },
      { id: 'mention', page: 'mention', url: syntheticBaseUrl + '?page=mention' }
    ]
  );
  assert.equal(result.items[0].label, '教育訓練首頁');
  assert.equal(typeof result.items[1].label, 'string');
  assert.ok(result.items[1].label.length > 0);
  assert.equal(typeof result.items[2].label, 'string');
  assert.ok(result.items[2].label.length > 0);
});

test('buildAdminNavigationConfig_ returns index and course-admin for COURSE_ADMIN_EMAILS-only user and all four for dual admin', () => {
  const { context: courseOnlyCtx } = createGasContext({
    allowedEmails: adminEmail,
    courseAdminEmails: ' ; ' + courseAdminEmail.toUpperCase() + '\nother-course@example.test '
  });
  const courseOnlyResult = toPlainJson(
    courseOnlyCtx.buildAdminNavigationConfig_(
      '  ' + courseAdminEmail + '  ',
      syntheticBaseUrl + '?page=index'
    )
  );
  assert.equal(courseOnlyResult.canAccessAdminNav, true);
  assert.equal(courseOnlyResult.webAppUrl, syntheticBaseUrl);
  assert.deepEqual(
    courseOnlyResult.items.map((item) => ({ id: item.id, page: item.page, url: item.url })),
    [
      { id: 'index', page: 'index', url: syntheticBaseUrl },
      { id: 'course-admin', page: 'course-admin', url: syntheticBaseUrl + '?page=course-admin' }
    ]
  );
  assert.equal(courseOnlyResult.items[0].label, '教育訓練首頁');
  assert.equal(courseOnlyResult.items[1].label, '課程管理');

  // 即使 DASHBOARD_ALLOWED_EMAILS 未設定（真實 GAS 環境），純課程管理員仍看到首頁與課程管理
  const { context: emptyMentionCtx } = createGasContext({
    allowedEmails: '',
    courseAdminEmails: courseAdminEmail,
    includeProcess: false
  });
  const emptyMentionResult = toPlainJson(
    emptyMentionCtx.buildAdminNavigationConfig_(courseAdminEmail, syntheticBaseUrl)
  );
  assert.equal(emptyMentionResult.canAccessAdminNav, true);
  assert.deepEqual(
    emptyMentionResult.items.map((item) => item.page),
    ['index', 'course-admin']
  );

  // 同時具備兩個名單權限：依序回傳 index, stats, mention, course-admin
  const { context: dualAdminCtx } = createGasContext({
    allowedEmails: adminEmail,
    courseAdminEmails: adminEmail + ',' + courseAdminEmail
  });
  const dualResult = toPlainJson(
    dualAdminCtx.buildAdminNavigationConfig_(adminEmail, syntheticBaseUrl)
  );
  assert.equal(dualResult.canAccessAdminNav, true);
  assert.deepEqual(
    dualResult.items.map((item) => ({ id: item.id, page: item.page, url: item.url })),
    [
      { id: 'index', page: 'index', url: syntheticBaseUrl },
      { id: 'stats', page: 'stats', url: syntheticBaseUrl + '?page=stats' },
      { id: 'mention', page: 'mention', url: syntheticBaseUrl + '?page=mention' },
      { id: 'course-admin', page: 'course-admin', url: syntheticBaseUrl + '?page=course-admin' }
    ]
  );
});

test('canAccessCourseAdmin_ and requireCourseAdmin_ enforce strict default-deny regardless of process.env', () => {
  const { context: nodeNoCourseListCtx } = createGasContext({
    viewerEmail: adminEmail,
    allowedEmails: adminEmail,
    courseAdminEmails: '',
    includeProcess: true
  });
  assert.equal(nodeNoCourseListCtx.canAccessCourseAdmin_(adminEmail), false);
  assert.equal(nodeNoCourseListCtx.canAccessCourseAdmin_(''), false);
  assert.throws(() => nodeNoCourseListCtx.requireCourseAdmin_(), /您沒有課程管理權限/);

  // 即使在 Node 環境 DASHBOARD_ALLOWED_EMAILS 為空，buildAdminNavigationConfig_ 仍不會誤放行 course-admin
  const { context: nodeEmptyBothCtx } = createGasContext({
    viewerEmail: adminEmail,
    allowedEmails: '',
    courseAdminEmails: '',
    includeProcess: true
  });
  const nodeResult = toPlainJson(
    nodeEmptyBothCtx.buildAdminNavigationConfig_(adminEmail, syntheticBaseUrl)
  );
  assert.equal(
    nodeResult.items.some((item) => item.page === 'course-admin'),
    false,
    'course-admin must never be exposed when COURSE_ADMIN_EMAILS is unset'
  );

  const { context: allowedCourseCtx } = createGasContext({
    viewerEmail: ' ' + courseAdminEmail.toUpperCase() + ' ',
    allowedEmails: '',
    courseAdminEmails: 'other@example.test; ' + courseAdminEmail
  });
  assert.equal(allowedCourseCtx.canAccessCourseAdmin_(courseAdminEmail), true);
  assert.equal(allowedCourseCtx.requireCourseAdmin_(), courseAdminEmail);
});

test('buildAdminNavigationConfig_ fails closed for unauthorized users, empty email, and missing allowlist in GAS', () => {
  const { context: allowlistCtx } = createGasContext({
    allowedEmails: adminEmail,
    courseAdminEmails: courseAdminEmail
  });
  const unauthorized = toPlainJson(allowlistCtx.buildAdminNavigationConfig_(learnerEmail, syntheticBaseUrl));
  assert.deepEqual(unauthorized, { canAccessAdminNav: false, webAppUrl: '', items: [] });

  const emptyEmail = toPlainJson(allowlistCtx.buildAdminNavigationConfig_('', syntheticBaseUrl));
  assert.deepEqual(emptyEmail, { canAccessAdminNav: false, webAppUrl: '', items: [] });

  // 即使在有 process.env 的測試環境，空 Email 也一律拒絕
  const { context: nodeCtx } = createGasContext({ allowedEmails: '', courseAdminEmails: '', includeProcess: true });
  const emptyInNode = toPlainJson(nodeCtx.buildAdminNavigationConfig_('   ', syntheticBaseUrl));
  assert.deepEqual(emptyInNode, { canAccessAdminNav: false, webAppUrl: '', items: [] });

  // 真實 GAS 環境（無 process）且白名單未設定時 Default-Deny
  const { context: gasNoAllowlistCtx } = createGasContext({
    allowedEmails: '',
    courseAdminEmails: '',
    includeProcess: false
  });
  const noAllowlist = toPlainJson(gasNoAllowlistCtx.buildAdminNavigationConfig_(adminEmail, syntheticBaseUrl));
  assert.deepEqual(noAllowlist, { canAccessAdminNav: false, webAppUrl: '', items: [] });
});

test('buildAdminNavigationConfig_ fails closed for invalid, sandbox, or non-http(s) base URLs', () => {
  const { context } = createGasContext({
    allowedEmails: adminEmail,
    courseAdminEmails: courseAdminEmail
  });
  const badUrls = [
    '',
    '#',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'https://n-abc123-0lu-script.googleusercontent.com/userCodeAppPanel',
    '/relative/path'
  ];

  for (const url of badUrls) {
    const result = toPlainJson(context.buildAdminNavigationConfig_(adminEmail, url));
    assert.deepEqual(
      result,
      { canAccessAdminNav: false, webAppUrl: '', items: [] },
      'Expected fail-closed for URL: ' + url
    );
    const courseResult = toPlainJson(context.buildAdminNavigationConfig_(courseAdminEmail, url));
    assert.deepEqual(
      courseResult,
      { canAccessAdminNav: false, webAppUrl: '', items: [] },
      'Expected fail-closed for course admin with URL: ' + url
    );
  }
});

test('getAdminNavigationConfig uses server session identity and fails closed on errors', () => {
  const { context: adminCtx } = createGasContext({
    viewerEmail: adminEmail,
    allowedEmails: adminEmail,
    courseAdminEmails: courseAdminEmail,
    serviceUrl: syntheticBaseUrl + '?page=stats'
  });
  // 即使嘗試傳入 courseAdminEmail 參數，仍以伺服端真實 Session（僅在 DASHBOARD_ALLOWED_EMAILS）為準
  const okResult = toPlainJson(adminCtx.getAdminNavigationConfig({ viewerEmail: courseAdminEmail }));
  assert.equal(okResult.canAccessAdminNav, true);
  assert.deepEqual(okResult.items.map((item) => item.page), ['index', 'stats', 'mention']);

  const { context: courseAdminCtx } = createGasContext({
    viewerEmail: courseAdminEmail,
    allowedEmails: adminEmail,
    courseAdminEmails: courseAdminEmail,
    serviceUrl: syntheticBaseUrl
  });
  const courseOnlyResult = toPlainJson(courseAdminCtx.getAdminNavigationConfig({ viewerEmail: adminEmail }));
  assert.equal(courseOnlyResult.canAccessAdminNav, true);
  assert.deepEqual(courseOnlyResult.items.map((item) => item.page), ['index', 'course-admin']);

  const { context: nonAdminCtx } = createGasContext({
    viewerEmail: learnerEmail,
    allowedEmails: adminEmail,
    courseAdminEmails: courseAdminEmail,
    serviceUrl: syntheticBaseUrl
  });
  // 即使傳入假管理員參數也必須以伺服端 Session 為準
  const deniedResult = toPlainJson(nonAdminCtx.getAdminNavigationConfig({ viewerEmail: adminEmail }));
  assert.deepEqual(deniedResult, { canAccessAdminNav: false, webAppUrl: '', items: [] });

  const { context: errCtx } = createGasContext({
    viewerEmail: adminEmail,
    allowedEmails: adminEmail,
    courseAdminEmails: adminEmail,
    throwOnSession: true
  });
  const errResult = toPlainJson(errCtx.getAdminNavigationConfig());
  assert.deepEqual(errResult, { canAccessAdminNav: false, webAppUrl: '', items: [] });
});

test('doGet renders course-admin only for COURSE_ADMIN_EMAILS via createTemplateFromFile', () => {
  const { context, templateCalls, htmlOutputCalls } = createGasContext({
    viewerEmail: courseAdminEmail,
    allowedEmails: '',
    courseAdminEmails: courseAdminEmail
  });
  context.doGet({ parameter: { page: 'course-admin' } });
  assert.ok(
    templateCalls.includes('course-admin'),
    'Expected course-admin to be evaluated via HtmlService.createTemplateFromFile'
  );
  assert.ok(
    !htmlOutputCalls.includes('course-admin'),
    'Expected course-admin not to use static createHtmlOutputFromFile'
  );

  // 僅在 DASHBOARD_ALLOWED_EMAILS 但不在 COURSE_ADMIN_EMAILS 時，直接造訪仍被阻擋
  const { context: mentionOnlyCtx, templateCalls: deniedTemplates } = createGasContext({
    viewerEmail: adminEmail,
    allowedEmails: adminEmail,
    courseAdminEmails: courseAdminEmail
  });
  const deniedOutput = mentionOnlyCtx.doGet({ parameter: { page: 'course-admin' } });
  assert.equal(deniedTemplates.includes('course-admin'), false);
  assert.match(deniedOutput.getContent(), /您沒有課程管理權限/);
});

// ==========================================
// 2. 前端 FAB 互動、安全與無障礙行為測試
// ==========================================

test('Admin_Nav_Fab displays collapsed FAB for admin, toggles menu, marks current page, and navigates via _top', () => {
  const harness = mountFabHarness({ currentPage: 'stats' });
  assert.equal(harness.root.hidden, true);
  assert.equal(harness.menu.hidden, true);

  harness.fireDomContentLoaded();
  assert.equal(harness.rpcCalls.length, 1);
  assert.equal(harness.rpcCalls[0].name, 'getAdminNavigationConfig');

  harness.rpcCalls[0].resolve({
    canAccessAdminNav: true,
    webAppUrl: syntheticBaseUrl,
    items: [
      {
        id: 'stats',
        page: 'stats',
        label: '即時統計',
        description: '簡易課程統計儀表板',
        url: syntheticBaseUrl + '?page=stats'
      },
      {
        id: 'mention',
        page: 'mention',
        label: '通知台',
        description: '未完成通知與報表匯出',
        url: syntheticBaseUrl + '?page=mention'
      }
    ]
  });

  // 授權後顯示 FAB，但選單預設維持收合
  assert.equal(harness.root.hidden, false);
  assert.equal(harness.menu.hidden, true);
  assert.equal(harness.toggle.getAttribute('aria-expanded'), 'false');

  const links = harness.menu.querySelectorAll('a');
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute('href'), syntheticBaseUrl + '?page=stats');
  assert.equal(links[0].getAttribute('target'), '_top');
  assert.equal(links[0].getAttribute('aria-current'), 'page');
  assert.equal(links[1].getAttribute('href'), syntheticBaseUrl + '?page=mention');
  assert.equal(links[1].getAttribute('target'), '_top');
  assert.equal(links[1].getAttribute('aria-current'), null);

  // 點擊 FAB 展開
  harness.toggle.dispatchEvent({ type: 'click' });
  assert.equal(harness.menu.hidden, false);
  assert.equal(harness.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(harness.root.classList.contains('is-open'), true);

  // 一般左鍵點擊通知台入口：阻擋 iframe 預設跳轉、收合選單、呼叫 window.open(url, '_top')
  const clickEvt = links[1].dispatchEvent({ type: 'click', button: 0 });
  assert.equal(clickEvt.defaultPrevented, true);
  assert.equal(harness.menu.hidden, true);
  assert.deepEqual(harness.openCalls, [
    { url: syntheticBaseUrl + '?page=mention', target: '_top' }
  ]);

  // 再次展開並測試 Ctrl/Cmd 點擊保留原生行為
  harness.toggle.dispatchEvent({ type: 'click' });
  assert.equal(harness.menu.hidden, false);
  const ctrlClickEvt = links[0].dispatchEvent({ type: 'click', button: 0, ctrlKey: true });
  assert.equal(ctrlClickEvt.defaultPrevented, false);
  assert.equal(harness.openCalls.length, 1);

  // 點擊外部收合
  harness.document.dispatchEvent({ type: 'click', target: harness.outsideNode });
  assert.equal(harness.menu.hidden, true);
  assert.equal(harness.toggle.getAttribute('aria-expanded'), 'false');

  // 展開後按 Escape 收合並將焦點歸還主按鈕
  harness.toggle.dispatchEvent({ type: 'click' });
  assert.equal(harness.menu.hidden, false);
  harness.toggle.focused = false;
  harness.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(harness.menu.hidden, true);
  assert.equal(harness.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(harness.toggle.focused, true);

  // 再次點擊主按鈕切換收合
  harness.toggle.dispatchEvent({ type: 'click' });
  assert.equal(harness.menu.hidden, false);
  harness.toggle.dispatchEvent({ type: 'click' });
  assert.equal(harness.menu.hidden, true);
});

test('Admin_Nav_Fab renders index and course-admin entries, marks current page, and navigates via _top', () => {
  const indexHarness = mountFabHarness({ currentPage: 'index' });
  indexHarness.fireDomContentLoaded();
  indexHarness.rpcCalls[0].resolve({
    canAccessAdminNav: true,
    webAppUrl: syntheticBaseUrl,
    items: [
      {
        id: 'index',
        page: 'index',
        label: '教育訓練首頁',
        description: '學員課程影片與測驗首頁',
        url: syntheticBaseUrl
      },
      {
        id: 'course-admin',
        page: 'course-admin',
        label: '課程管理',
        description: '課程草稿、題庫與發布設定',
        url: syntheticBaseUrl + '?page=course-admin'
      }
    ]
  });

  assert.equal(indexHarness.root.hidden, false);
  const indexLinks = indexHarness.menu.querySelectorAll('a');
  assert.equal(indexLinks.length, 2);
  assert.equal(indexLinks[0].getAttribute('data-admin-nav-item'), 'index');
  assert.equal(indexLinks[0].getAttribute('aria-current'), 'page');
  assert.equal(indexLinks[0].classList.contains('is-current'), true);
  const indexBadges = indexLinks[0].querySelectorAll('.admin-nav-fab-badge');
  assert.equal(indexBadges.length, 1);
  assert.equal(indexBadges[0].textContent, '目前頁面');

  assert.equal(indexLinks[1].getAttribute('data-admin-nav-item'), 'course-admin');
  assert.equal(indexLinks[1].getAttribute('aria-current'), null);

  indexHarness.toggle.dispatchEvent({ type: 'click' });
  const clickEvt = indexLinks[1].dispatchEvent({ type: 'click', button: 0 });
  assert.equal(clickEvt.defaultPrevented, true);
  assert.equal(indexHarness.menu.hidden, true);
  assert.deepEqual(indexHarness.openCalls, [
    { url: syntheticBaseUrl + '?page=course-admin', target: '_top' }
  ]);

  const courseAdminHarness = mountFabHarness({ currentPage: 'course-admin' });
  courseAdminHarness.fireDomContentLoaded();
  courseAdminHarness.rpcCalls[0].resolve({
    canAccessAdminNav: true,
    webAppUrl: syntheticBaseUrl,
    items: [
      {
        id: 'index',
        page: 'index',
        label: '教育訓練首頁',
        description: '學員課程影片與測驗首頁',
        url: syntheticBaseUrl
      },
      {
        id: 'stats',
        page: 'stats',
        label: '即時統計',
        description: '簡易課程統計儀表板',
        url: syntheticBaseUrl + '?page=stats'
      },
      {
        id: 'mention',
        page: 'mention',
        label: '通知台',
        description: '未完成通知與報表匯出',
        url: syntheticBaseUrl + '?page=mention'
      },
      {
        id: 'course-admin',
        page: 'course-admin',
        label: '課程管理',
        description: '課程草稿、題庫與發布設定',
        url: syntheticBaseUrl + '?page=course-admin'
      }
    ]
  });

  const adminLinks = courseAdminHarness.menu.querySelectorAll('a');
  assert.equal(adminLinks.length, 4);
  assert.equal(adminLinks[0].getAttribute('data-admin-nav-item'), 'index');
  assert.equal(adminLinks[0].getAttribute('aria-current'), null);
  assert.equal(adminLinks[3].getAttribute('data-admin-nav-item'), 'course-admin');
  assert.equal(adminLinks[3].getAttribute('aria-current'), 'page');
  assert.equal(adminLinks[3].classList.contains('is-current'), true);
  const badges = adminLinks[3].querySelectorAll('.admin-nav-fab-badge');
  assert.equal(badges.length, 1);
  assert.equal(badges[0].textContent, '目前頁面');

  // 從課程管理頁點擊教育訓練首頁，收合選單並透過 _top 導向基礎網址
  courseAdminHarness.toggle.dispatchEvent({ type: 'click' });
  const goHomeEvt = adminLinks[0].dispatchEvent({ type: 'click', button: 0 });
  assert.equal(goHomeEvt.defaultPrevented, true);
  assert.equal(courseAdminHarness.menu.hidden, true);
  assert.deepEqual(courseAdminHarness.openCalls, [
    { url: syntheticBaseUrl, target: '_top' }
  ]);
});

test('Admin_Nav_Fab stays hidden for unauthorized, shadow auth, RPC failure, and unsafe URLs', () => {
  // 1. Shadow Auth 不發起 RPC 且維持隱藏
  const shadowHarness = mountFabHarness({
    currentPage: 'index',
    appAuth: { isShadowAuth: true }
  });
  shadowHarness.fireDomContentLoaded();
  assert.equal(shadowHarness.rpcCalls.length, 0);
  assert.equal(shadowHarness.root.hidden, true);

  // 2. 非管理員回應維持隱藏
  const deniedHarness = mountFabHarness({ currentPage: 'index' });
  deniedHarness.fireDomContentLoaded();
  deniedHarness.rpcCalls[0].resolve({ canAccessAdminNav: false, webAppUrl: '', items: [] });
  assert.equal(deniedHarness.root.hidden, true);

  // 3. RPC 失敗維持隱藏
  const failHarness = mountFabHarness({ currentPage: 'index' });
  failHarness.fireDomContentLoaded();
  failHarness.rpcCalls[0].reject(new Error('network error'));
  assert.equal(failHarness.root.hidden, true);

  // 4. 拒絕非 http(s) URL（例如 javascript: XSS payload）
  const xssHarness = mountFabHarness({ currentPage: 'index' });
  xssHarness.fireDomContentLoaded();
  xssHarness.rpcCalls[0].resolve({
    canAccessAdminNav: true,
    webAppUrl: 'javascript:alert(1)',
    items: [
      { id: 'stats', page: 'stats', label: '惡意連結', url: 'javascript:alert(1)' }
    ]
  });
  assert.equal(xssHarness.root.hidden, true);
  assert.equal(xssHarness.menu.querySelectorAll('a').length, 0);

  // 5. 無 google.script.run 時維持隱藏
  const offlineHarness = mountFabHarness({ currentPage: 'index', hasGoogleScript: false });
  offlineHarness.fireDomContentLoaded();
  assert.equal(offlineHarness.root.hidden, true);
});

// ==========================================
// 3. 靜態安全與四頁掛載契約測試
// ==========================================

test('Admin_Nav_Fab.html satisfies GAS HtmlService safety constraints (zero backticks, zero template tags)', () => {
  const fabHtml = fs.readFileSync('Admin_Nav_Fab.html', 'utf8');
  assert.equal(/`/.test(fabHtml), false, 'Admin_Nav_Fab.html must not contain backticks');
  assert.equal(/<\?/.test(fabHtml), false, 'Admin_Nav_Fab.html must not contain GAS template tags');
  assert.match(fabHtml, /id="admin-nav-fab"[^>]*\bhidden\b/, 'FAB root must be hidden by default');
  assert.match(fabHtml, /z-index:\s*45\b/, 'FAB z-index must stay at 45 (above header, below modals)');
});

test('all four Web App host pages mount Admin_Nav_Fab with matching data-admin-nav-page attribute', () => {
  const pages = [
    { file: 'index.html', page: 'index' },
    { file: 'stats.html', page: 'stats' },
    { file: 'mention.html', page: 'mention' },
    { file: 'course-admin.html', page: 'course-admin' }
  ];

  for (const entry of pages) {
    const html = fs.readFileSync(entry.file, 'utf8');
    assert.match(
      html,
      new RegExp('<body[^>]*\\bdata-admin-nav-page="' + entry.page + '"'),
      entry.file + ' must declare data-admin-nav-page="' + entry.page + '" on <body>'
    );
    assert.match(
      html,
      /<\?!=\s*include\('Admin_Nav_Fab'\);?\s*\?>/,
      entry.file + " must include('Admin_Nav_Fab')"
    );
  }
});
