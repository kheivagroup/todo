(() => {
  'use strict';

  const STORAGE_TASKS_KEY = 'syncdo.tasks.v1';
  const STORAGE_CONFIG_KEY = 'syncdo.config.v1';
  const STORAGE_DIRTY_KEY = 'syncdo.dirtyIds.v1';
  const GIST_FILENAME = 'syncdo-tasks.json';

  const PRIORITY_WEIGHT = { high: 3, medium: 2, low: 1 };

  // ---------- Utilities ----------

  function generateId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 't_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function detectDefaultDeviceName() {
    const ua = navigator.userAgent || '';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Android/i.test(ua)) return 'Android';
    if (/Mac OS X/i.test(ua)) return 'Mac';
    if (/Windows/i.test(ua)) return 'Windows PC';
    if (/Linux/i.test(ua)) return 'Linux PC';
    return 'Browser Device';
  }

  function formatRelativeTime(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Date.now() - ts);
    const sec = Math.floor(diff / 1000);
    if (sec < 10) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return new Date(ts).toLocaleDateString();
  }

  function formatDateTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function todayIsoDate() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function normalizeTask(raw, fallbackId) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || fallbackId || generateId());
    const status = raw.status === 'closed' ? 'closed' : 'open';
    const priority = ['high', 'medium', 'low'].includes(raw.priority) ? raw.priority : 'medium';
    const now = Date.now();
    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now;
    const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;

    return {
      id,
      title: String(raw.title || '').trim() || 'Untitled task',
      notes: String(raw.notes || ''),
      status,
      priority,
      tag: String(raw.tag || '').trim(),
      dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.dueDate || '')) ? String(raw.dueDate) : '',
      createdAt,
      createdBy: String(raw.createdBy || 'Unknown device'),
      closedAt: status === 'closed' ? (Number(raw.closedAt) || updatedAt) : null,
      closedBy: status === 'closed' ? String(raw.closedBy || raw.updatedBy || 'Unknown device') : null,
      updatedAt,
      updatedBy: String(raw.updatedBy || raw.createdBy || 'Unknown device'),
      deleted: Boolean(raw.deleted)
    };
  }

  function normalizeTaskCollection(input) {
    const map = {};
    if (!input) return map;
    if (Array.isArray(input)) {
      for (const item of input) {
        const t = normalizeTask(item);
        if (t) map[t.id] = t;
      }
      return map;
    }
    if (typeof input === 'object') {
      const source = input.tasks && typeof input.tasks === 'object' && !Array.isArray(input.tasks)
        ? input.tasks
        : input;
      if (Array.isArray(input.tasks)) {
        return normalizeTaskCollection(input.tasks);
      }
      for (const [key, val] of Object.entries(source)) {
        const t = normalizeTask(val, key);
        if (t) map[t.id] = t;
      }
    }
    return map;
  }

  function pickNewerTask(a, b) {
    if (a.updatedAt !== b.updatedAt) {
      return a.updatedAt > b.updatedAt ? a : b;
    }
    // Deterministic tie-breaker across devices
    if (a.deleted !== b.deleted) return a.deleted ? a : b;
    if (a.status !== b.status) return a.status === 'closed' ? a : b;
    return String(a.updatedBy) >= String(b.updatedBy) ? a : b;
  }

  function tasksEqual(a, b) {
    return (
      a.id === b.id &&
      a.title === b.title &&
      a.notes === b.notes &&
      a.status === b.status &&
      a.priority === b.priority &&
      a.tag === b.tag &&
      a.dueDate === b.dueDate &&
      a.createdAt === b.createdAt &&
      a.createdBy === b.createdBy &&
      a.closedAt === b.closedAt &&
      a.closedBy === b.closedBy &&
      a.updatedAt === b.updatedAt &&
      a.updatedBy === b.updatedBy &&
      a.deleted === b.deleted
    );
  }

  function mergeTaskMaps(localMap, remoteMap) {
    const mergedMap = {};
    const localNeedsPushIds = [];
    let remoteUpdatedCount = 0;

    const allIds = new Set([...Object.keys(localMap), ...Object.keys(remoteMap)]);
    for (const id of allIds) {
      const localTask = localMap[id];
      const remoteTask = remoteMap[id];

      if (localTask && !remoteTask) {
        mergedMap[id] = localTask;
        localNeedsPushIds.push(id);
      } else if (!localTask && remoteTask) {
        mergedMap[id] = remoteTask;
        if (!remoteTask.deleted) remoteUpdatedCount += 1;
      } else if (localTask && remoteTask) {
        const winner = pickNewerTask(localTask, remoteTask);
        mergedMap[id] = winner;
        if (winner === localTask && !tasksEqual(localTask, remoteTask)) {
          localNeedsPushIds.push(id);
        } else if (winner === remoteTask && !tasksEqual(localTask, remoteTask)) {
          remoteUpdatedCount += 1;
        }
      }
    }

    return { mergedMap, localNeedsPushIds, remoteUpdatedCount };
  }

  function encodeBase64Json(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }

  function decodeBase64Json(str) {
    const binary = atob(str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json);
  }

  // ---------- State ----------

  const defaultConfig = {
    deviceId: generateId(),
    deviceName: detectDefaultDeviceName(),
    provider: 'local', // 'local' | 'firebase' | 'gist' | 'custom'
    theme: window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    firebase: {
      url: '',
      room: '',
      auth: ''
    },
    gist: {
      token: '',
      gistId: ''
    },
    custom: {
      url: '',
      token: '',
      sse: false
    }
  };

  let config = loadConfig();
  let tasksMap = loadTasks();
  let dirtyIds = loadDirtyIds();
  let activeFilter = 'all'; // 'all' | 'open' | 'closed'
  let searchQuery = '';
  let priorityFilter = 'all';
  let sortBy = 'newest';

  let eventSource = null;
  let pollTimer = null;
  let syncDebounceTimer = null;
  let isSyncing = false;
  let syncPendingAfterCurrent = false;
  let lastSyncedAt = null;
  let broadcastChannel = null;

  try {
    if ('BroadcastChannel' in window) {
      broadcastChannel = new BroadcastChannel('syncdo_channel');
    }
  } catch (_) {
    broadcastChannel = null;
  }

  // ---------- DOM Elements ----------

  const el = {
    syncStatusBtn: document.getElementById('syncStatusBtn'),
    syncStatusText: document.getElementById('syncStatusText'),
    syncNowBtn: document.getElementById('syncNowBtn'),
    openSyncModalBtn: document.getElementById('openSyncModalBtn'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    themeIcon: document.getElementById('themeIcon'),

    statOpen: document.getElementById('statOpen'),
    statClosed: document.getElementById('statClosed'),
    statHigh: document.getElementById('statHigh'),
    statPercent: document.getElementById('statPercent'),
    progressBar: document.getElementById('progressBar'),
    progressFill: document.getElementById('progressFill'),

    taskForm: document.getElementById('taskForm'),
    taskTitleInput: document.getElementById('taskTitleInput'),
    taskNotesInput: document.getElementById('taskNotesInput'),
    taskPriorityInput: document.getElementById('taskPriorityInput'),
    taskTagInput: document.getElementById('taskTagInput'),
    taskDueInput: document.getElementById('taskDueInput'),

    tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
    countAll: document.getElementById('countAll'),
    countOpen: document.getElementById('countOpen'),
    countClosed: document.getElementById('countClosed'),
    searchInput: document.getElementById('searchInput'),
    priorityFilter: document.getElementById('priorityFilter'),
    sortSelect: document.getElementById('sortSelect'),

    deviceBadge: document.getElementById('deviceBadge'),
    closeAllVisibleBtn: document.getElementById('closeAllVisibleBtn'),
    clearClosedBtn: document.getElementById('clearClosedBtn'),

    taskList: document.getElementById('taskList'),
    emptyState: document.getElementById('emptyState'),
    emptyTitle: document.getElementById('emptyTitle'),
    emptySubtitle: document.getElementById('emptySubtitle'),

    // Edit Modal
    editModal: document.getElementById('editModal'),
    closeEditModalBtn: document.getElementById('closeEditModalBtn'),
    editTaskForm: document.getElementById('editTaskForm'),
    editTaskId: document.getElementById('editTaskId'),
    editTitleInput: document.getElementById('editTitleInput'),
    editNotesInput: document.getElementById('editNotesInput'),
    editPriorityInput: document.getElementById('editPriorityInput'),
    editTagInput: document.getElementById('editTagInput'),
    editDueInput: document.getElementById('editDueInput'),
    editTaskMeta: document.getElementById('editTaskMeta'),
    editToggleStatusBtn: document.getElementById('editToggleStatusBtn'),
    editDeleteBtn: document.getElementById('editDeleteBtn'),

    // Sync Modal
    syncModal: document.getElementById('syncModal'),
    closeSyncModalBtn: document.getElementById('closeSyncModalBtn'),
    deviceNameInput: document.getElementById('deviceNameInput'),
    syncProviderSelect: document.getElementById('syncProviderSelect'),
    panelLocal: document.getElementById('panelLocal'),
    panelFirebase: document.getElementById('panelFirebase'),
    panelGist: document.getElementById('panelGist'),
    panelCustom: document.getElementById('panelCustom'),
    fbUrlInput: document.getElementById('fbUrlInput'),
    fbRoomInput: document.getElementById('fbRoomInput'),
    fbAuthInput: document.getElementById('fbAuthInput'),
    generateFbRoomBtn: document.getElementById('generateFbRoomBtn'),
    gistTokenInput: document.getElementById('gistTokenInput'),
    gistIdInput: document.getElementById('gistIdInput'),
    createGistBtn: document.getElementById('createGistBtn'),
    customUrlInput: document.getElementById('customUrlInput'),
    customTokenInput: document.getElementById('customTokenInput'),
    customSseInput: document.getElementById('customSseInput'),
    copyPairLinkBtn: document.getElementById('copyPairLinkBtn'),
    exportJsonBtn: document.getElementById('exportJsonBtn'),
    importJsonInput: document.getElementById('importJsonInput'),
    syncDiagnostics: document.getElementById('syncDiagnostics'),
    disconnectSyncBtn: document.getElementById('disconnectSyncBtn'),
    syncNowModalBtn: document.getElementById('syncNowModalBtn'),
    saveSyncBtn: document.getElementById('saveSyncBtn'),

    toastContainer: document.getElementById('toastContainer')
  };

  // ---------- Persistence ----------

  function loadConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_CONFIG_KEY) || '{}');
      return {
        ...defaultConfig,
        ...saved,
        firebase: { ...defaultConfig.firebase, ...(saved.firebase || {}) },
        gist: { ...defaultConfig.gist, ...(saved.gist || {}) },
        custom: { ...defaultConfig.custom, ...(saved.custom || {}) }
      };
    } catch (_) {
      return { ...defaultConfig };
    }
  }

  function saveConfig() {
    localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(config));
  }

  function loadTasks() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_TASKS_KEY) || '{}');
      return normalizeTaskCollection(raw);
    } catch (_) {
      return {};
    }
  }

  function saveTasks({ broadcast = true } = {}) {
    localStorage.setItem(STORAGE_TASKS_KEY, JSON.stringify(tasksMap));
    if (broadcast && broadcastChannel) {
      broadcastChannel.postMessage({ type: 'tasks-updated', sender: config.deviceId });
    }
  }

  function loadDirtyIds() {
    try {
      const arr = JSON.parse(localStorage.getItem(STORAGE_DIRTY_KEY) || '[]');
      return new Set(Array.isArray(arr) ? arr : []);
    } catch (_) {
      return new Set();
    }
  }

  function saveDirtyIds() {
    localStorage.setItem(STORAGE_DIRTY_KEY, JSON.stringify(Array.from(dirtyIds)));
  }

  // ---------- UI Helpers ----------

  function showToast(message, variant = 'default') {
    const toast = document.createElement('div');
    toast.className = 'toast' + (variant !== 'default' ? ` toast-${variant}` : '');
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 3200);
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', config.theme);
    el.themeIcon.textContent = config.theme === 'dark' ? '☀️' : '🌙';
  }

  function setSyncStatus(state, text, diagnostic) {
    el.syncStatusBtn.className = `sync-pill status-${state}`;
    el.syncStatusText.textContent = text;
    if (diagnostic) {
      el.syncDiagnostics.textContent = diagnostic;
    }
    el.syncNowBtn.hidden = config.provider === 'local';
    el.syncNowBtn.classList.toggle('spinning', state === 'syncing');
  }

  function updateDeviceBadge() {
    const providerNames = {
      local: 'Local Only',
      firebase: `Firebase Room: ${config.firebase.room || 'unset'}`,
      gist: `GitHub Gist: ${config.gist.gistId ? config.gist.gistId.slice(0, 8) + '…' : 'unset'}`,
      custom: 'Custom Server'
    };
    el.deviceBadge.textContent = `Device: ${config.deviceName} • ${providerNames[config.provider] || 'Local'}`;
  }

  // ---------- Task CRUD ----------

  function markChanged(ids, { triggerSync = true } = {}) {
    for (const id of ids) dirtyIds.add(id);
    saveDirtyIds();
    saveTasks();
    render();
    if (triggerSync && config.provider !== 'local') {
      scheduleDebouncedSync();
    }
  }

  function createTask({ title, notes, priority, tag, dueDate }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return;

    const now = Date.now();
    const task = {
      id: generateId(),
      title: cleanTitle,
      notes: String(notes || '').trim(),
      status: 'open',
      priority: ['high', 'medium', 'low'].includes(priority) ? priority : 'medium',
      tag: String(tag || '').trim(),
      dueDate: dueDate || '',
      createdAt: now,
      createdBy: config.deviceName,
      closedAt: null,
      closedBy: null,
      updatedAt: now,
      updatedBy: config.deviceName,
      deleted: false
    };

    tasksMap[task.id] = task;
    markChanged([task.id]);
    showToast('Task created', 'success');
  }

  function toggleTaskStatus(id) {
    const task = tasksMap[id];
    if (!task || task.deleted) return;

    const now = Date.now();
    const nextClosed = task.status !== 'closed';
    tasksMap[id] = {
      ...task,
      status: nextClosed ? 'closed' : 'open',
      closedAt: nextClosed ? now : null,
      closedBy: nextClosed ? config.deviceName : null,
      updatedAt: now,
      updatedBy: config.deviceName
    };

    markChanged([id]);
    showToast(nextClosed ? 'Task closed' : 'Task reopened', 'success');
  }

  function updateTask(id, patch) {
    const task = tasksMap[id];
    if (!task || task.deleted) return;

    const now = Date.now();
    tasksMap[id] = {
      ...task,
      title: String(patch.title || task.title).trim() || task.title,
      notes: String(patch.notes ?? task.notes).trim(),
      priority: ['high', 'medium', 'low'].includes(patch.priority) ? patch.priority : task.priority,
      tag: String(patch.tag ?? task.tag).trim(),
      dueDate: patch.dueDate ?? task.dueDate,
      updatedAt: now,
      updatedBy: config.deviceName
    };

    markChanged([id]);
    showToast('Task updated');
  }

  function deleteTask(id) {
    const task = tasksMap[id];
    if (!task || task.deleted) return;

    const now = Date.now();
    tasksMap[id] = {
      ...task,
      deleted: true,
      updatedAt: now,
      updatedBy: config.deviceName
    };

    markChanged([id]);
    showToast('Task deleted');
  }

  function closeAllOpen() {
    const now = Date.now();
    const changed = [];
    for (const task of Object.values(tasksMap)) {
      if (!task.deleted && task.status === 'open') {
        tasksMap[task.id] = {
          ...task,
          status: 'closed',
          closedAt: now,
          closedBy: config.deviceName,
          updatedAt: now,
          updatedBy: config.deviceName
        };
        changed.push(task.id);
      }
    }
    if (!changed.length) {
      showToast('No open tasks to close');
      return;
    }
    markChanged(changed);
    showToast(`Closed ${changed.length} task${changed.length === 1 ? '' : 's'}`, 'success');
  }

  function clearClosedTasks() {
    const closed = Object.values(tasksMap).filter((t) => !t.deleted && t.status === 'closed');
    if (!closed.length) {
      showToast('No closed tasks to delete');
      return;
    }
    if (!confirm(`Delete ${closed.length} closed task${closed.length === 1 ? '' : 's'} across all synced devices?`)) {
      return;
    }
    const now = Date.now();
    const changed = [];
    for (const t of closed) {
      tasksMap[t.id] = {
        ...t,
        deleted: true,
        updatedAt: now,
        updatedBy: config.deviceName
      };
      changed.push(t.id);
    }
    markChanged(changed);
    showToast(`Deleted ${changed.length} closed task${changed.length === 1 ? '' : 's'}`);
  }

  // ---------- Rendering ----------

  function getFilteredTasks() {
    const q = searchQuery.trim().toLowerCase();
    const list = Object.values(tasksMap).filter((task) => {
      if (task.deleted) return false;
      if (activeFilter !== 'all' && task.status !== activeFilter) return false;
      if (priorityFilter !== 'all' && task.priority !== priorityFilter) return false;
      if (q) {
        const hay = `${task.title} ${task.notes} ${task.tag} ${task.createdBy} ${task.closedBy || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      // Always keep open tasks above closed tasks when viewing All
      if (activeFilter === 'all' && a.status !== b.status) {
        return a.status === 'open' ? -1 : 1;
      }
      if (sortBy === 'priority') {
        const diff = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
        if (diff !== 0) return diff;
      } else if (sortBy === 'due') {
        if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
        if (a.dueDate) return -1;
        if (b.dueDate) return 1;
      } else if (sortBy === 'updated') {
        return b.updatedAt - a.updatedAt;
      }
      return b.createdAt - a.createdAt;
    });

    return list;
  }

  function render() {
    const visibleAll = Object.values(tasksMap).filter((t) => !t.deleted);
    const openCount = visibleAll.filter((t) => t.status === 'open').length;
    const closedCount = visibleAll.filter((t) => t.status === 'closed').length;
    const highOpenCount = visibleAll.filter((t) => t.status === 'open' && t.priority === 'high').length;
    const totalCount = visibleAll.length;
    const pct = totalCount ? Math.round((closedCount / totalCount) * 100) : 0;

    el.statOpen.textContent = String(openCount);
    el.statClosed.textContent = String(closedCount);
    el.statHigh.textContent = String(highOpenCount);
    el.statPercent.textContent = `${pct}%`;
    el.progressFill.style.width = `${pct}%`;
    el.progressBar.setAttribute('aria-valuenow', String(pct));

    el.countAll.textContent = String(totalCount);
    el.countOpen.textContent = String(openCount);
    el.countClosed.textContent = String(closedCount);

    updateDeviceBadge();

    const filtered = getFilteredTasks();
    el.taskList.textContent = '';

    if (filtered.length === 0) {
      el.emptyState.hidden = false;
      if (totalCount === 0) {
        el.emptyTitle.textContent = 'No tasks yet';
        el.emptySubtitle.textContent = 'Add a task above, or open Sync Setup to connect your phone, tablet, and computer.';
      } else {
        el.emptyTitle.textContent = 'No matching tasks';
        el.emptySubtitle.textContent = 'Try switching the status tab or clearing your search filter.';
      }
      return;
    }

    el.emptyState.hidden = true;
    const today = todayIsoDate();
    const fragment = document.createDocumentFragment();

    for (const task of filtered) {
      const li = document.createElement('li');
      li.className = 'task-item' + (task.status === 'closed' ? ' is-closed' : '');
      li.dataset.id = task.id;

      // Checkbox / Close toggle
      const checkBtn = document.createElement('button');
      checkBtn.type = 'button';
      checkBtn.className = 'task-check';
      checkBtn.setAttribute('aria-label', task.status === 'closed' ? `Reopen "${task.title}"` : `Close "${task.title}"`);
      checkBtn.title = task.status === 'closed' ? 'Reopen task' : 'Close task';
      checkBtn.textContent = task.status === 'closed' ? '✓' : '';
      checkBtn.addEventListener('click', () => toggleTaskStatus(task.id));

      // Content
      const content = document.createElement('div');
      content.className = 'task-content';

      const top = document.createElement('div');
      top.className = 'task-top';

      const title = document.createElement('h3');
      title.className = 'task-title';
      title.textContent = task.title;
      top.appendChild(title);

      const prioBadge = document.createElement('span');
      prioBadge.className = `badge badge-${task.priority}`;
      prioBadge.textContent = task.priority.toUpperCase();
      top.appendChild(prioBadge);

      if (task.tag) {
        const tagBadge = document.createElement('span');
        tagBadge.className = 'badge badge-tag';
        tagBadge.textContent = `#${task.tag}`;
        top.appendChild(tagBadge);
      }

      if (task.dueDate) {
        const isOverdue = task.status === 'open' && task.dueDate < today;
        const dueBadge = document.createElement('span');
        dueBadge.className = 'badge ' + (isOverdue ? 'badge-overdue' : 'badge-tag');
        dueBadge.textContent = isOverdue ? `Overdue: ${task.dueDate}` : `Due: ${task.dueDate}`;
        top.appendChild(dueBadge);
      }

      if (task.status === 'closed') {
        const closedBadge = document.createElement('span');
        closedBadge.className = 'badge badge-closed';
        closedBadge.textContent = 'CLOSED';
        top.appendChild(closedBadge);
      }

      content.appendChild(top);

      if (task.notes) {
        const notes = document.createElement('p');
        notes.className = 'task-notes';
        notes.textContent = task.notes;
        content.appendChild(notes);
      }

      const meta = document.createElement('div');
      meta.className = 'task-meta';
      const metaParts = [`Created on ${task.createdBy} (${formatDateTime(task.createdAt)})`];
      if (task.status === 'closed' && task.closedAt) {
        metaParts.push(`Closed on ${task.closedBy || 'device'} (${formatDateTime(task.closedAt)})`);
      } else if (task.updatedAt > task.createdAt) {
        metaParts.push(`Edited on ${task.updatedBy} (${formatRelativeTime(task.updatedAt)})`);
      }
      if (dirtyIds.has(task.id) && config.provider !== 'local') {
        metaParts.push('Pending sync');
      }
      meta.textContent = metaParts.join(' • ');
      content.appendChild(meta);

      // Actions
      const actions = document.createElement('div');
      actions.className = 'task-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'task-action-btn close-btn';
      toggleBtn.textContent = task.status === 'closed' ? 'Reopen' : 'Close';
      toggleBtn.addEventListener('click', () => toggleTaskStatus(task.id));

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'task-action-btn';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => openEditModal(task.id));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'task-action-btn delete-btn';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', () => deleteTask(task.id));

      actions.append(toggleBtn, editBtn, delBtn);

      li.append(checkBtn, content, actions);
      fragment.appendChild(li);
    }

    el.taskList.appendChild(fragment);
  }

  // ---------- Edit Modal ----------

  function openEditModal(id) {
    const task = tasksMap[id];
    if (!task || task.deleted) return;

    el.editTaskId.value = task.id;
    el.editTitleInput.value = task.title;
    el.editNotesInput.value = task.notes;
    el.editPriorityInput.value = task.priority;
    el.editTagInput.value = task.tag;
    el.editDueInput.value = task.dueDate;
    el.editToggleStatusBtn.textContent = task.status === 'closed' ? 'Reopen Task' : 'Close Task';

    const details = [
      `Created by ${task.createdBy} on ${formatDateTime(task.createdAt)}`,
      task.status === 'closed' && task.closedAt
        ? `Closed by ${task.closedBy || 'device'} on ${formatDateTime(task.closedAt)}`
        : `Last updated by ${task.updatedBy} on ${formatDateTime(task.updatedAt)}`
    ];
    el.editTaskMeta.textContent = details.join(' • ');
    el.editModal.hidden = false;
    el.editTitleInput.focus();
  }

  function closeEditModal() {
    el.editModal.hidden = true;
  }

  // ---------- Sync Modal UI ----------

  function updateProviderPanels(provider) {
    el.panelLocal.hidden = provider !== 'local';
    el.panelFirebase.hidden = provider !== 'firebase';
    el.panelGist.hidden = provider !== 'gist';
    el.panelCustom.hidden = provider !== 'custom';
  }

  function openSyncModal() {
    el.deviceNameInput.value = config.deviceName;
    el.syncProviderSelect.value = config.provider;
    el.fbUrlInput.value = config.firebase.url;
    el.fbRoomInput.value = config.firebase.room;
    el.fbAuthInput.value = config.firebase.auth;
    el.gistTokenInput.value = config.gist.token;
    el.gistIdInput.value = config.gist.gistId;
    el.customUrlInput.value = config.custom.url;
    el.customTokenInput.value = config.custom.token;
    el.customSseInput.checked = Boolean(config.custom.sse);

    updateProviderPanels(config.provider);
    el.syncModal.hidden = false;
  }

  function closeSyncModal() {
    el.syncModal.hidden = true;
  }

  // ---------- Cloud Sync Engine ----------

  function stopRealtimeAndPolling() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleDebouncedSync() {
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      syncNow({ quiet: true });
    }, 350);
  }

  function isProviderConfigured() {
    if (config.provider === 'firebase') {
      return Boolean(config.firebase.url.trim() && config.firebase.room.trim());
    }
    if (config.provider === 'gist') {
      return Boolean(config.gist.token.trim() && config.gist.gistId.trim());
    }
    if (config.provider === 'custom') {
      return Boolean(config.custom.url.trim());
    }
    return false;
  }

  function getFirebaseBaseUrl() {
    const cleanUrl = config.firebase.url.trim().replace(/\/+$/, '');
    const room = encodeURIComponent(config.firebase.room.trim());
    return `${cleanUrl}/rooms/${room}/tasks`;
  }

  function getFirebaseQueryString() {
    const auth = config.firebase.auth.trim();
    return auth ? `?auth=${encodeURIComponent(auth)}` : '';
  }

  async function syncFirebase() {
    const base = getFirebaseBaseUrl();
    const qs = getFirebaseQueryString();

    const res = await fetch(`${base}.json${qs}`);
    if (!res.ok) {
      throw new Error(`Firebase error (${res.status})`);
    }
    const remoteRaw = await res.json();
    const remoteMap = normalizeTaskCollection(remoteRaw);
    const { mergedMap, localNeedsPushIds, remoteUpdatedCount } = mergeTaskMaps(tasksMap, remoteMap);

    // Push only tasks that are new/updated locally or in dirtyIds
    const pushIds = new Set([...localNeedsPushIds, ...dirtyIds]);
    if (pushIds.size > 0) {
      const patchBody = {};
      for (const id of pushIds) {
        if (mergedMap[id]) {
          patchBody[id] = mergedMap[id];
        }
      }
      if (Object.keys(patchBody).length > 0) {
        const patchRes = await fetch(`${base}.json${qs}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patchBody)
        });
        if (!patchRes.ok) {
          throw new Error(`Firebase push failed (${patchRes.status})`);
        }
      }
    }

    tasksMap = mergedMap;
    dirtyIds.clear();
    saveDirtyIds();
    saveTasks();
    render();
    return remoteUpdatedCount;
  }

  async function syncGist() {
    const token = config.gist.token.trim();
    const gistId = config.gist.gistId.trim();
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`
    };

    const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, { headers });
    if (!res.ok) {
      throw new Error(`GitHub Gist error (${res.status})`);
    }
    const gistData = await res.json();
    const fileObj = gistData.files && gistData.files[GIST_FILENAME];

    let remoteMap = {};
    if (fileObj && fileObj.content) {
      try {
        remoteMap = normalizeTaskCollection(JSON.parse(fileObj.content));
      } catch (_) {
        remoteMap = {};
      }
    }

    const { mergedMap, localNeedsPushIds, remoteUpdatedCount } = mergeTaskMaps(tasksMap, remoteMap);

    if (localNeedsPushIds.length > 0 || dirtyIds.size > 0 || !fileObj) {
      const patchRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        method: 'PATCH',
        headers: {
          ...headers,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          files: {
            [GIST_FILENAME]: {
              content: JSON.stringify({
                updatedAt: Date.now(),
                updatedBy: config.deviceName,
                tasks: mergedMap
              }, null, 2)
            }
          }
        })
      });
      if (!patchRes.ok) {
        throw new Error(`GitHub Gist push failed (${patchRes.status})`);
      }
    }

    tasksMap = mergedMap;
    dirtyIds.clear();
    saveDirtyIds();
    saveTasks();
    render();
    return remoteUpdatedCount;
  }

  async function createNewSyncGist() {
    const token = el.gistTokenInput.value.trim();
    if (!token) {
      showToast('Enter your GitHub Personal Access Token first', 'error');
      return;
    }
    el.createGistBtn.disabled = true;
    el.createGistBtn.textContent = 'Creating...';
    try {
      const res = await fetch('https://api.github.com/gists', {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          description: 'SyncDo Cross-Device To-Do List',
          public: false,
          files: {
            [GIST_FILENAME]: {
              content: JSON.stringify({
                updatedAt: Date.now(),
                updatedBy: el.deviceNameInput.value.trim() || config.deviceName,
                tasks: tasksMap
              }, null, 2)
            }
          }
        })
      });
      if (!res.ok) {
        throw new Error(`GitHub returned ${res.status}`);
      }
      const data = await res.json();
      el.gistIdInput.value = data.id;
      showToast('Private Sync Gist created! Click Save & Connect.', 'success');
    } catch (err) {
      showToast(`Could not create Gist: ${err.message}`, 'error');
    } finally {
      el.createGistBtn.disabled = false;
      el.createGistBtn.textContent = 'Create Sync Gist';
    }
  }

  async function syncCustomServer() {
    const url = config.custom.url.trim();
    const headers = {};
    if (config.custom.token.trim()) {
      headers.Authorization = `Bearer ${config.custom.token.trim()}`;
    }

    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`Server error (${res.status})`);
    }
    const remoteRaw = await res.json();
    const remoteMap = normalizeTaskCollection(remoteRaw);
    const { mergedMap, localNeedsPushIds, remoteUpdatedCount } = mergeTaskMaps(tasksMap, remoteMap);

    if (localNeedsPushIds.length > 0 || dirtyIds.size > 0) {
      const putRes = await fetch(url, {
        method: 'PUT',
        headers: {
          ...headers,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          updatedAt: Date.now(),
          updatedBy: config.deviceName,
          tasks: mergedMap
        })
      });
      if (!putRes.ok) {
        throw new Error(`Server push failed (${putRes.status})`);
      }
    }

    tasksMap = mergedMap;
    dirtyIds.clear();
    saveDirtyIds();
    saveTasks();
    render();
    return remoteUpdatedCount;
  }

  async function syncNow({ quiet = false } = {}) {
    if (config.provider === 'local') {
      setSyncStatus('local', 'Local Only', 'Status: Local storage active (same-device tabs sync automatically)');
      return;
    }
    if (!isProviderConfigured()) {
      setSyncStatus('warning', 'Setup Needed', 'Status: Please finish filling out sync settings');
      return;
    }
    if (!navigator.onLine) {
      setSyncStatus('offline', 'Offline (Queued)', `Status: Offline • ${dirtyIds.size} pending local change(s)`);
      return;
    }
    if (isSyncing) {
      syncPendingAfterCurrent = true;
      return;
    }

    isSyncing = true;
    setSyncStatus('syncing', 'Syncing...', 'Status: Syncing with cloud...');

    try {
      let remoteUpdates = 0;
      if (config.provider === 'firebase') {
        remoteUpdates = await syncFirebase();
      } else if (config.provider === 'gist') {
        remoteUpdates = await syncGist();
      } else if (config.provider === 'custom') {
        remoteUpdates = await syncCustomServer();
      }

      lastSyncedAt = Date.now();
      const label = config.provider === 'firebase' ? 'Live Synced' : 'Synced';
      setSyncStatus(
        'synced',
        label,
        `Status: Connected (${config.provider}) • Last synced ${formatDateTime(lastSyncedAt)}`
      );

      if (!quiet) {
        showToast(
          remoteUpdates > 0
            ? `Synced ${remoteUpdates} update${remoteUpdates === 1 ? '' : 's'} from other devices`
            : 'All devices up to date',
          'success'
        );
      } else if (remoteUpdates > 0) {
        showToast(`Synced ${remoteUpdates} update${remoteUpdates === 1 ? '' : 's'}`, 'success');
      }
    } catch (err) {
      setSyncStatus('error', 'Sync Error', `Error: ${err.message}`);
      if (!quiet) showToast(`Sync failed: ${err.message}`, 'error');
    } finally {
      isSyncing = false;
      if (syncPendingAfterCurrent) {
        syncPendingAfterCurrent = false;
        syncNow({ quiet: true });
      }
    }
  }

  function startSyncTransport() {
    stopRealtimeAndPolling();

    if (config.provider === 'local') {
      setSyncStatus('local', 'Local Only', 'Status: Local storage active (same-device tabs sync automatically)');
      return;
    }

    if (!isProviderConfigured()) {
      setSyncStatus('warning', 'Setup Needed', 'Status: Incomplete sync configuration');
      return;
    }

    // Initial sync pull/push
    syncNow({ quiet: true });

    if (config.provider === 'firebase' && 'EventSource' in window) {
      const streamUrl = `${getFirebaseBaseUrl()}.json${getFirebaseQueryString()}`;
      try {
        eventSource = new EventSource(streamUrl);
        const handleFirebaseEvent = (ev) => {
          try {
            const payload = JSON.parse(ev.data);
            if (!payload) return;
            if (ev.type === 'put' && payload.path === '/') {
              const remoteMap = normalizeTaskCollection(payload.data);
              const { mergedMap, remoteUpdatedCount } = mergeTaskMaps(tasksMap, remoteMap);
              if (remoteUpdatedCount > 0) {
                tasksMap = mergedMap;
                saveTasks();
                render();
                showToast(`Synced ${remoteUpdatedCount} update${remoteUpdatedCount === 1 ? '' : 's'}`, 'success');
              }
              lastSyncedAt = Date.now();
              setSyncStatus('synced', 'Live Synced', `Status: Live SSE connected • ${formatDateTime(lastSyncedAt)}`);
              return;
            }
            // For granular put/patch events, reconcile cleanly
            scheduleDebouncedSync();
          } catch (_) {
            scheduleDebouncedSync();
          }
        };
        eventSource.addEventListener('put', handleFirebaseEvent);
        eventSource.addEventListener('patch', handleFirebaseEvent);
        eventSource.onerror = () => {
          if (!navigator.onLine) {
            setSyncStatus('offline', 'Offline (Queued)', 'Status: Offline — waiting for connection');
          } else {
            setSyncStatus('warning', 'Reconnecting...', 'Status: Reconnecting live stream...');
          }
        };
      } catch (_) {
        // Fallback to polling if EventSource fails
      }
      // Gentle safety poll every 45s in addition to SSE
      pollTimer = setInterval(() => {
        if (!document.hidden) syncNow({ quiet: true });
      }, 45000);
    } else if (config.provider === 'gist') {
      pollTimer = setInterval(() => {
        if (!document.hidden) syncNow({ quiet: true });
      }, 15000);
    } else if (config.provider === 'custom') {
      if (config.custom.sse && 'EventSource' in window) {
        const clean = config.custom.url.trim().replace(/\/+$/, '');
        const sseUrl = clean.endsWith('/events') ? clean : `${clean}/events`;
        try {
          eventSource = new EventSource(sseUrl);
          eventSource.onmessage = () => scheduleDebouncedSync();
          eventSource.addEventListener('update', () => scheduleDebouncedSync());
        } catch (_) {
          // Ignore SSE setup error; fallback poll still runs
        }
      }
      pollTimer = setInterval(() => {
        if (!document.hidden) syncNow({ quiet: true });
      }, 15000);
    }
  }

  // ---------- Pairing Link & Backup ----------

  function buildConfigFromModalInputs() {
    return {
      ...config,
      deviceName: el.deviceNameInput.value.trim() || config.deviceName,
      provider: el.syncProviderSelect.value,
      firebase: {
        url: el.fbUrlInput.value.trim(),
        room: el.fbRoomInput.value.trim(),
        auth: el.fbAuthInput.value.trim()
      },
      gist: {
        token: el.gistTokenInput.value.trim(),
        gistId: el.gistIdInput.value.trim()
      },
      custom: {
        url: el.customUrlInput.value.trim(),
        token: el.customTokenInput.value.trim(),
        sse: el.customSseInput.checked
      }
    };
  }

  async function copyPairingLink() {
    const draft = buildConfigFromModalInputs();
    if (draft.provider === 'local') {
      showToast('Select Firebase, GitHub Gist, or Custom Server first', 'error');
      return;
    }

    const hasSecret =
      (draft.provider === 'firebase' && draft.firebase.auth) ||
      (draft.provider === 'gist' && draft.gist.token) ||
      (draft.provider === 'custom' && draft.custom.token);

    let includeSecrets = false;
    if (hasSecret) {
      includeSecrets = confirm(
        'Include your access token/secret inside the pairing link?\n\n' +
        'Click OK for one-click setup on your own device (keep the link private).\n' +
        'Click Cancel to share only the Room/Gist ID (you will paste the token on the other device).'
      );
    }

    const payload = { provider: draft.provider };
    if (draft.provider === 'firebase') {
      payload.firebase = {
        url: draft.firebase.url,
        room: draft.firebase.room,
        auth: includeSecrets ? draft.firebase.auth : ''
      };
    } else if (draft.provider === 'gist') {
      payload.gist = {
        gistId: draft.gist.gistId,
        token: includeSecrets ? draft.gist.token : ''
      };
    } else if (draft.provider === 'custom') {
      payload.custom = {
        url: draft.custom.url,
        sse: draft.custom.sse,
        token: includeSecrets ? draft.custom.token : ''
      };
    }

    const baseUrl = window.location.href.split('#')[0];
    const link = `${baseUrl}#sync=${encodeURIComponent(encodeBase64Json(payload))}`;

    try {
      await navigator.clipboard.writeText(link);
      showToast('Pairing link copied! Open it on your other device.', 'success');
    } catch (_) {
      prompt('Copy this pairing link and open it on your other device:', link);
    }
  }

  function applyPairingHashIfPresent() {
    const hash = window.location.hash || '';
    if (!hash.startsWith('#sync=')) return;

    try {
      const encoded = decodeURIComponent(hash.slice('#sync='.length));
      const payload = decodeBase64Json(encoded);
      if (payload && ['firebase', 'gist', 'custom'].includes(payload.provider)) {
        config = {
          ...config,
          provider: payload.provider,
          firebase: { ...config.firebase, ...(payload.firebase || {}) },
          gist: { ...config.gist, ...(payload.gist || {}) },
          custom: { ...config.custom, ...(payload.custom || {}) }
        };
        saveConfig();
        history.replaceState(null, '', window.location.pathname + window.location.search);
        showToast(`Paired with ${payload.provider} sync!`, 'success');
        if (!isProviderConfigured()) {
          openSyncModal();
          showToast('Please enter your access token to finish pairing');
        }
      }
    } catch (_) {
      showToast('Invalid pairing link', 'error');
    }
  }

  function exportTasksJson() {
    const blob = new Blob(
      [JSON.stringify({ exportedAt: new Date().toISOString(), device: config.deviceName, tasks: tasksMap }, null, 2)],
      { type: 'application/json' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `syncdo-backup-${todayIsoDate()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Backup JSON exported', 'success');
  }

  function importTasksJson(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        const importedMap = normalizeTaskCollection(parsed);
        const { mergedMap, localNeedsPushIds, remoteUpdatedCount } = mergeTaskMaps(tasksMap, importedMap);
        tasksMap = mergedMap;
        for (const id of Object.keys(importedMap)) {
          if (mergedMap[id] === importedMap[id]) dirtyIds.add(id);
        }
        for (const id of localNeedsPushIds) dirtyIds.add(id);
        saveDirtyIds();
        saveTasks();
        render();
        if (config.provider !== 'local') syncNow({ quiet: true });
        showToast(`Imported ${Object.keys(importedMap).length} task(s) (${remoteUpdatedCount} updated)`, 'success');
      } catch (_) {
        showToast('Invalid JSON backup file', 'error');
      }
    };
    reader.readAsText(file);
  }

  // ---------- Event Bindings ----------

  el.taskForm.addEventListener('submit', (e) => {
    e.preventDefault();
    createTask({
      title: el.taskTitleInput.value,
      notes: el.taskNotesInput.value,
      priority: el.taskPriorityInput.value,
      tag: el.taskTagInput.value,
      dueDate: el.taskDueInput.value
    });
    el.taskTitleInput.value = '';
    el.taskNotesInput.value = '';
    el.taskTitleInput.focus();
  });

  for (const btn of el.tabButtons) {
    btn.addEventListener('click', () => {
      activeFilter = btn.dataset.filter || 'all';
      for (const b of el.tabButtons) {
        const isActive = b === btn;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', String(isActive));
      }
      render();
    });
  }

  el.searchInput.addEventListener('input', () => {
    searchQuery = el.searchInput.value;
    render();
  });

  el.priorityFilter.addEventListener('change', () => {
    priorityFilter = el.priorityFilter.value;
    render();
  });

  el.sortSelect.addEventListener('change', () => {
    sortBy = el.sortSelect.value;
    render();
  });

  el.closeAllVisibleBtn.addEventListener('click', closeAllOpen);
  el.clearClosedBtn.addEventListener('click', clearClosedTasks);

  el.themeToggleBtn.addEventListener('click', () => {
    config.theme = config.theme === 'dark' ? 'light' : 'dark';
    saveConfig();
    applyTheme();
  });

  // Edit modal events
  el.closeEditModalBtn.addEventListener('click', closeEditModal);
  el.editModal.addEventListener('click', (e) => {
    if (e.target === el.editModal) closeEditModal();
  });
  el.editTaskForm.addEventListener('submit', (e) => {
    e.preventDefault();
    updateTask(el.editTaskId.value, {
      title: el.editTitleInput.value,
      notes: el.editNotesInput.value,
      priority: el.editPriorityInput.value,
      tag: el.editTagInput.value,
      dueDate: el.editDueInput.value
    });
    closeEditModal();
  });
  el.editToggleStatusBtn.addEventListener('click', () => {
    toggleTaskStatus(el.editTaskId.value);
    closeEditModal();
  });
  el.editDeleteBtn.addEventListener('click', () => {
    deleteTask(el.editTaskId.value);
    closeEditModal();
  });

  // Sync modal events
  el.syncStatusBtn.addEventListener('click', openSyncModal);
  el.openSyncModalBtn.addEventListener('click', openSyncModal);
  el.closeSyncModalBtn.addEventListener('click', closeSyncModal);
  el.syncModal.addEventListener('click', (e) => {
    if (e.target === el.syncModal) closeSyncModal();
  });
  el.syncProviderSelect.addEventListener('change', () => {
    updateProviderPanels(el.syncProviderSelect.value);
  });
  el.generateFbRoomBtn.addEventListener('click', () => {
    const code = 'room-' + Math.random().toString(36).slice(2, 6) + '-' + Math.random().toString(36).slice(2, 6);
    el.fbRoomInput.value = code;
  });
  el.createGistBtn.addEventListener('click', createNewSyncGist);
  el.copyPairLinkBtn.addEventListener('click', copyPairingLink);
  el.exportJsonBtn.addEventListener('click', exportTasksJson);
  el.importJsonInput.addEventListener('change', (e) => {
    importTasksJson(e.target.files[0]);
    e.target.value = '';
  });

  el.saveSyncBtn.addEventListener('click', async () => {
    config = buildConfigFromModalInputs();
    saveConfig();
    render();
    closeSyncModal();
    startSyncTransport();
    if (config.provider !== 'local') {
      await syncNow({ quiet: false });
    } else {
      showToast('Saved local settings');
    }
  });

  el.disconnectSyncBtn.addEventListener('click', () => {
    config.provider = 'local';
    saveConfig();
    stopRealtimeAndPolling();
    el.syncProviderSelect.value = 'local';
    updateProviderPanels('local');
    setSyncStatus('local', 'Local Only', 'Status: Disconnected from cloud (local storage active)');
    render();
    showToast('Switched to Local Only mode');
  });

  el.syncNowBtn.addEventListener('click', () => syncNow({ quiet: false }));
  el.syncNowModalBtn.addEventListener('click', async () => {
    config = buildConfigFromModalInputs();
    saveConfig();
    render();
    startSyncTransport();
    await syncNow({ quiet: false });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!el.editModal.hidden) closeEditModal();
      if (!el.syncModal.hidden) closeSyncModal();
    }
  });

  // Same-device tab sync
  if (broadcastChannel) {
    broadcastChannel.onmessage = (ev) => {
      if (ev.data && ev.data.type === 'tasks-updated' && ev.data.sender !== config.deviceId) {
        tasksMap = loadTasks();
        dirtyIds = loadDirtyIds();
        render();
      }
    };
  }

  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_TASKS_KEY) {
      tasksMap = loadTasks();
      render();
    } else if (e.key === STORAGE_CONFIG_KEY) {
      config = loadConfig();
      applyTheme();
      render();
    }
  });

  window.addEventListener('online', () => {
    if (config.provider !== 'local') {
      showToast('Back online — syncing tasks...');
      syncNow({ quiet: true });
    }
  });

  window.addEventListener('offline', () => {
    if (config.provider !== 'local') {
      setSyncStatus('offline', 'Offline (Queued)', 'Status: Offline — new/closed tasks will sync automatically when online');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && config.provider !== 'local') {
      syncNow({ quiet: true });
    }
  });

  // ---------- Initialize ----------

  applyTheme();
  applyPairingHashIfPresent();
  render();
  startSyncTransport();
})();
