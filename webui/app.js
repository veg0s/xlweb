(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var state = {
    torrents: [],
    transfer: {},
    prefs: null,
    filter: 'all',
    query: '',
    selected: {},
    timer: null
  };

  var LABELS = {
    downloading: '下载中',
    forcedDL: '下载中',
    stalledDL: '等待中',
    metaDL: '获取元数据',
    queuedDL: '排队中',
    checkingDL: '校验中',
    pausedDL: '已暂停',
    uploading: '做种中',
    forcedUP: '做种中',
    stalledUP: '做种等待',
    queuedUP: '排队做种',
    checkingUP: '校验中',
    pausedUP: '做种暂停',
    error: '错误',
    missingFiles: '文件丢失',
    unknown: '未知'
  };

  var CHIP = {
    downloading: 'downloading',
    forcedDL: 'downloading',
    stalledDL: 'downloading',
    metaDL: 'meta',
    queuedDL: 'queued',
    checkingDL: 'downloading',
    pausedDL: 'paused',
    uploading: 'done',
    forcedUP: 'done',
    stalledUP: 'done',
    queuedUP: 'queued',
    checkingUP: 'done',
    pausedUP: 'paused',
    error: 'error',
    missingFiles: 'error',
    unknown: 'queued'
  };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    var units = ['KB', 'MB', 'GB', 'TB', 'PB'];
    var i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
    return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i];
  }

  function fmtSpeed(n) {
    n = Number(n) || 0;
    return n > 0 ? fmtBytes(n) + '/s' : '0 B/s';
  }

  function fmtEta(sec) {
    sec = Number(sec);
    if (!isFinite(sec) || sec <= 0 || sec >= 8640000) return '—';
    if (sec < 60) return Math.ceil(sec) + ' 秒';
    var m = Math.floor(sec / 60);
    if (m < 60) return m + ' 分';
    var h = Math.floor(m / 60);
    m = m % 60;
    if (h < 24) return h + ' 时 ' + m + ' 分';
    return Math.floor(h / 24) + ' 天 ' + (h % 24) + ' 时';
  }

  function fmtDate(ts) {
    ts = Number(ts);
    if (!ts) return '—';
    try { return new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }); }
    catch (e) { return String(ts); }
  }

  function isPaused(t) { return /^paused/.test(t.state); }
  function isComplete(t) { return Number(t.progress) >= 0.999 || /^(uploading|stalledUP|queuedUP|checkingUP|forcedUP)/.test(t.state); }
  function isDownloading(t) { return /^(downloading|stalledDL|metaDL|queuedDL|checkingDL|forcedDL)/.test(t.state); }

  function api(path, opts) {
    opts = opts || {};
    opts.credentials = 'same-origin';
    return fetch('/api/v2' + path, opts).then(function (res) {
      if (res.status === 403) {
        showLogin();
        throw new Error('登录已失效，请重新登录');
      }
      return res.text().then(function (body) {
        if (!res.ok) throw new Error(body || ('HTTP ' + res.status));
        return body;
      });
    });
  }

  function apiJson(path) {
    return api(path).then(function (body) { return JSON.parse(body); });
  }

  function postForm(path, fields) {
    var body = new URLSearchParams();
    Object.keys(fields).forEach(function (k) { body.set(k, fields[k]); });
    return api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
  }

  function toast(msg, isError) {
    var t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (isError ? ' error' : '');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.className = 'toast hidden'; }, 3200);
  }

  function showLogin() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
  }

  function showApp() {
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');
    refresh();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(function () {
      refresh(true);
    }, 2000);
  }

  function refresh(silent) {
    return Promise.all([
      apiJson('/torrents/info').then(function (r) { state.torrents = Array.isArray(r) ? r : []; }),
      apiJson('/transfer/info').then(function (r) { state.transfer = r || {}; })
    ]).then(function () {
      render();
    }).catch(function (e) {
      if (!silent) toast(e.message || '刷新失败', true);
    });
  }

  function render() {
    var down = state.transfer.dl_info_speed || 0;
    var up = state.transfer.up_info_speed || 0;
    $('speed-down').textContent = fmtSpeed(down);
    $('speed-up').textContent = fmtSpeed(up);

    var active = 0, paused = 0, done = 0;
    state.torrents.forEach(function (t) {
      if (isComplete(t)) done++;
      else if (isPaused(t)) paused++;
      else if (isDownloading(t)) active++;
    });
    $('counts').textContent = state.torrents.length + ' 个任务 · ' +
      active + ' 下载中 · ' + paused + ' 暂停 · ' + done + ' 完成';

    var q = state.query.trim().toLowerCase();
    var list = state.torrents.filter(function (t) {
      if (state.filter === 'downloading' && !isDownloading(t)) return false;
      if (state.filter === 'paused' && !isPaused(t)) return false;
      if (state.filter === 'completed' && !isComplete(t)) return false;
      if (q && String(t.name || '').toLowerCase().indexOf(q) < 0) return false;
      return true;
    });

    var tbody = $('rows');
    tbody.innerHTML = '';
    $('empty').classList.toggle('hidden', list.length > 0);

    var known = {};
    state.torrents.forEach(function (t) { known[t.hash] = true; });
    Object.keys(state.selected).forEach(function (h) {
      if (!known[h]) delete state.selected[h];
    });

    var frag = document.createDocumentFragment();
    list.forEach(function (t) { frag.appendChild(renderRow(t)); });
    tbody.appendChild(frag);

    var all = list.length > 0 && list.every(function (t) { return state.selected[t.hash]; });
    $('select-all').checked = all;
    updateBatchBar();
  }

  function selectedHashes() {
    return Object.keys(state.selected).filter(function (h) { return state.selected[h]; });
  }

  function updateBatchBar() {
    var n = selectedHashes().length;
    $('batchbar').classList.toggle('hidden', n === 0);
    $('batch-count').textContent = '已选 ' + n + ' 项';
  }

  function clearSelection() {
    state.selected = {};
    render();
  }

  function renderRow(t) {
    var tr = el('tr');
    tr.setAttribute('data-hash', t.hash);

    var tdSel = el('td', 'col-select');
    var sel = document.createElement('input');
    sel.type = 'checkbox';
    sel.className = 'row-select';
    sel.checked = !!state.selected[t.hash];
    sel.setAttribute('aria-label', '选择任务');
    sel.addEventListener('change', function () {
      if (sel.checked) state.selected[t.hash] = true;
      else delete state.selected[t.hash];
      updateBatchBar();
      var list = Array.prototype.slice.call(document.querySelectorAll('#rows tr'));
      var boxes = list.map(function (row) { return row.querySelector('.row-select'); });
      $('select-all').checked = boxes.length > 0 && boxes.every(function (b) { return b && b.checked; });
    });
    tdSel.appendChild(sel);

    var tdName = el('td', 'col-name');
    var cell = el('div', 'name-cell');
    var name = el('div', 'name', t.name || '(未命名)');
    name.title = t.name || '';
    name.addEventListener('click', function () { openDetails(t); });
    var sub = el('div', 'sub', t.save_path || '');
    sub.title = t.save_path || '';
    cell.appendChild(name);
    cell.appendChild(sub);
    tdName.appendChild(cell);

    var tdSize = el('td', 'col-size', fmtBytes(t.size));
    var tdProg = el('td', 'col-progress');
    var line = el('div', 'progress-line');
    var bar = el('div', 'bar');
    var fill = el('div', 'bar-fill');
    var pct = Math.max(0, Math.min(1, Number(t.progress) || 0));
    fill.style.width = (pct * 100).toFixed(2) + '%';
    if (pct >= 0.999) fill.className = 'bar-fill done';
    bar.appendChild(fill);
    line.appendChild(bar);
    line.appendChild(el('span', 'pct', (pct * 100).toFixed(pct >= 0.1 ? 1 : 2) + '%'));
    tdProg.appendChild(line);
    tdProg.appendChild(el('div', 'progress-meta',
      fmtBytes(t.downloaded || (t.size * pct)) + ' / ' + fmtBytes(t.size)));

    var tdState = el('td', 'col-state');
    var st = t.state || 'unknown';
    tdState.appendChild(el('span', 'chip chip-' + (CHIP[st] || 'queued'), LABELS[st] || st));

    var speed = Number(t.dlspeed) > 0 ? t.dlspeed : t.upspeed;
    var tdSpeed = el('td', 'col-speed', fmtSpeed(speed));
    var tdEta = el('td', 'col-eta', (isComplete(t) || isPaused(t)) ? '—' : fmtEta(t.eta));

    var tdAct = el('td', 'col-actions');
    var actWrap = el('div', 'actions-cell');
    var pauseBtn = el('button', 'icon-btn', isPaused(t) ? '继续' : '暂停');
    pauseBtn.type = 'button';
    pauseBtn.title = isPaused(t) ? '继续任务' : '暂停任务';
    pauseBtn.addEventListener('click', function () {
      doAction(t.hash, isPaused(t) ? 'resume' : 'pause');
    });
    var delBtn = el('button', 'icon-btn danger', '删除');
    delBtn.type = 'button';
    delBtn.title = '删除任务';
    delBtn.addEventListener('click', function () { openDelete(t); });
    actWrap.appendChild(pauseBtn);
    actWrap.appendChild(delBtn);
    tdAct.appendChild(actWrap);

    [tdSel, tdName, tdSize, tdProg, tdState, tdSpeed, tdEta, tdAct].forEach(function (td) { tr.appendChild(td); });
    return tr;
  }

  function doAction(hash, action) {
    postForm('/torrents/' + action, { hashes: hash }).then(function () {
      toast(action === 'pause' ? '已暂停' : '已继续');
      refresh();
    }).catch(function (e) { toast(e.message || '操作失败', true); });
  }

  function batchAction(action) {
    var hashes = selectedHashes();
    if (!hashes.length) return;
    postForm('/torrents/' + action, { hashes: hashes.join('|') }).then(function () {
      toast(action === 'pause' ? '已暂停 ' + hashes.length + ' 个任务'
        : action === 'resume' ? '已恢复 ' + hashes.length + ' 个任务'
        : '已删除 ' + hashes.length + ' 个任务');
      state.selected = {};
      refresh();
    }).catch(function (e) { toast(e.message || '批量操作失败', true); });
  }

  function openBatchDelete() {
    var hashes = selectedHashes();
    if (!hashes.length) return;
    var wrap = el('div');
    wrap.appendChild(el('p', null, '确定删除选中的 ' + hashes.length + ' 个任务吗？'));
    var label = el('label');
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = false;
    label.appendChild(cb);
    label.appendChild(document.createTextNode(' 同时删除已下载的文件'));
    wrap.appendChild(label);
    openModal({
      title: '批量删除',
      body: wrap,
      buttons: [
        { label: '取消' },
        {
          label: '删除', cls: 'btn-danger', onClick: function (close) {
            postForm('/torrents/delete', {
              hashes: hashes.join('|'),
              deleteFiles: cb.checked ? 'true' : 'false'
            }).then(function () {
              close();
              toast('已删除 ' + hashes.length + ' 个任务');
              state.selected = {};
              refresh();
            }).catch(function (e) { toast(e.message || '删除失败', true); });
          }
        }
      ]
    });
  }

  function openModal(opts) {
    var backdrop = el('div', 'modal-backdrop');
    var modal = el('div', 'modal' + (opts.wide ? ' wide' : ''));
    var head = el('div', 'modal-head');
    head.appendChild(el('h3', null, opts.title));
    var closeBtn = el('button', 'close', '×');
    closeBtn.type = 'button';
    head.appendChild(closeBtn);
    var body = el('div', 'modal-body');
    if (opts.body) body.appendChild(opts.body);
    var foot = el('div', 'modal-foot');
    (opts.buttons || []).forEach(function (b) {
      var btn = el('button', 'btn' + (b.cls ? ' ' + b.cls : ''), b.label);
      btn.type = 'button';
      btn.addEventListener('click', function () { if (b.onClick) b.onClick(close); else close(); });
      foot.appendChild(btn);
    });
    modal.appendChild(head);
    modal.appendChild(body);
    modal.appendChild(foot);
    backdrop.appendChild(modal);
    $('modal-root').appendChild(backdrop);

    function close() { backdrop.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) close(); });
    document.addEventListener('keydown', onKey);
    setTimeout(function () { var f = body.querySelector('input,textarea'); if (f) f.focus(); }, 30);
    return { el: modal, body: body, close: close };
  }

  function openDelete(t) {
    var wrap = el('div');
    wrap.appendChild(el('p', null, '确定删除 “' + (t.name || t.hash) + '” 吗？'));
    var label = el('label');
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = false;
    label.appendChild(cb);
    label.appendChild(document.createTextNode(' 同时删除已下载的文件'));
    wrap.appendChild(label);

    openModal({
      title: '删除任务',
      body: wrap,
      buttons: [
        { label: '取消' },
        {
          label: '删除', cls: 'btn-danger', onClick: function (close) {
            postForm('/torrents/delete', { hashes: t.hash, deleteFiles: cb.checked ? 'true' : 'false' })
              .then(function () { close(); toast('已删除'); refresh(); })
              .catch(function (e) { toast(e.message || '删除失败', true); });
          }
        }
      ]
    });
  }

  function openPathPicker(initial, onPick) {
    var cur = initial || (state.prefs && state.prefs.save_path) || '';
    var wrap = el('div');
    wrap.innerHTML =
      '<div class="path-bar">' +
      '<button id="path-up" class="btn btn-sm" type="button">上一级</button>' +
      '<code id="path-now">—</code>' +
      '<button id="path-new" class="btn btn-sm" type="button">新建文件夹</button>' +
      '</div>' +
      '<div id="path-list" class="path-list"><div class="muted">加载中…</div></div>' +
      '<div id="path-error" class="error"></div>';
    var modal = openModal({
      title: '选择保存目录',
      body: wrap,
      buttons: [
        { label: '取消' },
        {
          label: '选择此目录', cls: 'btn-primary', onClick: function (close) {
            onPick(cur);
            close();
          }
        }
      ]
    });
    function load(p) {
      $('path-error').textContent = '';
      apiJson('/app/listDirectory?path=' + encodeURIComponent(p)).then(function (data) {
        cur = data.path;
        $('path-now').textContent = cur;
        $('path-up').disabled = !data.parent;
        $('path-up').onclick = data.parent ? function () { load(data.parent); } : null;
        var list = $('path-list');
        list.innerHTML = '';
        if (!data.dirs.length) list.appendChild(el('div', 'muted', '（没有子目录）'));
        data.dirs.forEach(function (d) {
          var row = el('button', 'path-item', '📁 ' + d.name);
          row.type = 'button';
          row.addEventListener('click', function () { load(d.path); });
          list.appendChild(row);
        });
      }).catch(function (e) {
        $('path-error').textContent = e.message || '无法读取目录';
      });
    }
    $('path-new').addEventListener('click', function () {
      var name = window.prompt('新建文件夹名称');
      if (!name) return;
      postForm('/app/makeDirectory', { path: cur + '/' + name }).then(function () { load(cur); })
        .catch(function (e) { $('path-error').textContent = e.message || '创建失败'; });
    });
    load(cur);
    return modal;
  }

  function openAdd() {
    var wrap = el('div');
    wrap.innerHTML =
      '<div class="radio-group">' +
      '<label><input type="radio" name="add-mode" value="url" checked> 链接</label>' +
      '<label><input type="radio" name="add-mode" value="file"> 种子文件</label>' +
      '</div>' +
      '<div id="add-url-panel" class="field">' +
      '<label>磁力 / eD2K / HTTP / .torrent URL（一行一个）</label>' +
      '<textarea id="add-urls" placeholder="magnet:?xt=urn:btih:... 或 ed2k://|file|..."></textarea>' +
      '</div>' +
      '<div id="add-file-panel" class="field hidden">' +
      '<label>选择 .torrent 文件</label>' +
      '<label class="file-box" for="add-file">点击选择文件' +
      '<input id="add-file" type="file" accept=".torrent,application/x-bittorrent" multiple hidden>' +
      '</label>' +
      '<div id="add-file-name" class="file-name"></div>' +
      '</div>' +
      '<div class="field"><label>保存路径（留空使用默认）</label>' +
      '<div class="path-row"><input id="add-savepath" type="text" placeholder="">' +
      '<button id="browse-path" class="btn btn-sm" type="button">选择…</button></div></div>' +
      '<div class="field"><label><input id="add-paused" type="checkbox"> 添加后暂停</label></div>' +
      '<div id="add-error" class="error"></div>';

    var modal = openModal({
      title: '添加任务',
      body: wrap,
      buttons: [
        { label: '取消' },
        {
          label: '添加', cls: 'btn-primary', onClick: function (close) {
            submitAdd(close);
          }
        }
      ]
    });

    $('browse-path').addEventListener('click', function () {
      openPathPicker($('add-savepath').value.trim(), function (p) {
        $('add-savepath').value = p;
      });
    });

    var radios = wrap.querySelectorAll('input[name="add-mode"]');
    for (var i = 0; i < radios.length; i++) {
      radios[i].addEventListener('change', function () {
        var mode = wrap.querySelector('input[name="add-mode"]:checked').value;
        $('add-url-panel').classList.toggle('hidden', mode !== 'url');
        $('add-file-panel').classList.toggle('hidden', mode !== 'file');
      });
    }

    var fileInput = $('add-file');
    fileInput.addEventListener('change', function () {
      var names = [];
      for (var j = 0; j < fileInput.files.length; j++) names.push(fileInput.files[j].name);
      $('add-file-name').textContent = names.join('、');
    });

    if (state.prefs && state.prefs.save_path) {
      $('add-savepath').placeholder = state.prefs.save_path;
    }
    return modal;
  }

  function submitAdd(close) {
    var mode = document.querySelector('input[name="add-mode"]:checked').value;
    var err = $('add-error');
    err.textContent = '';
    var fd = new FormData();
    if (mode === 'file') {
      var fileInput = $('add-file');
      if (!fileInput.files.length) { err.textContent = '请选择 .torrent 文件'; return; }
      for (var i = 0; i < fileInput.files.length; i++) {
        fd.append('torrents', fileInput.files[i], fileInput.files[i].name);
      }
    } else {
      var urls = $('add-urls').value.trim();
      if (!urls) { err.textContent = '请填写链接'; return; }
      fd.append('urls', urls);
    }
    var savepath = $('add-savepath').value.trim();
    if (savepath) fd.append('savepath', savepath);
    if ($('add-paused').checked) fd.append('paused', 'true');

    fetch('/api/v2/torrents/add', { method: 'POST', body: fd, credentials: 'same-origin' })
      .then(function (res) {
        return res.text().then(function (body) {
          if (res.status === 403) { showLogin(); throw new Error('登录已失效'); }
          if (!res.ok) throw new Error(body || ('HTTP ' + res.status));
          return body;
        });
      })
      .then(function (body) {
        if (body.trim() !== 'Ok.') throw new Error(body || '添加失败');
        close();
        toast('已添加');
        refresh();
      })
      .catch(function (e) { err.textContent = e.message || '添加失败'; });
  }

  function openDetails(t) {
    var wrap = el('div');
    wrap.appendChild(el('div', 'muted', '加载中…'));
    var modal = openModal({ title: t.name || '任务详情', body: wrap, wide: true, buttons: [{ label: '关闭' }] });

    Promise.all([
      apiJson('/torrents/files?hash=' + encodeURIComponent(t.hash)),
      apiJson('/torrents/properties?hash=' + encodeURIComponent(t.hash))
    ]).then(function (res) {
      var files = Array.isArray(res[0]) ? res[0] : [];
      var p = res[1] || {};
      wrap.innerHTML = '';

      var dl = el('dl', 'kv');
      function row(k, v) {
        dl.appendChild(el('dt', null, k));
        dl.appendChild(el('dd', null, v));
      }
      row('保存路径', p.save_path || t.save_path || '—');
      row('总大小', fmtBytes(p.total_size || t.size));
      row('已下载', fmtBytes(p.total_downloaded || (t.size * (t.progress || 0))));
      row('分享率', Number(p.share_ratio || t.ratio || 0).toFixed(2));
      row('添加时间', fmtDate(p.addition_date || t.added_on));
      row('连接数', p.nb_connections || t.num_leechs || 0);
      wrap.appendChild(dl);

      wrap.appendChild(el('h4', null, '文件（' + files.length + '）'));
      if (!files.length) {
        wrap.appendChild(el('div', 'muted', '没有文件信息'));
        return;
      }
      var table = el('table', 'files');
      var thead = el('thead');
      var hr = el('tr');
      ['路径', '大小'].forEach(function (h) { hr.appendChild(el('th', null, h)); });
      thead.appendChild(hr);
      table.appendChild(thead);
      var tb = el('tbody');
      files.forEach(function (f) {
        var tr = el('tr');
        tr.appendChild(el('td', 'path', f.name));
        tr.appendChild(el('td', null, fmtBytes(f.size)));
        tb.appendChild(tr);
      });
      table.appendChild(tb);
      wrap.appendChild(table);
      wrap.appendChild(el('div', 'muted', '内核未提供分文件进度，以上为文件清单；任务总进度见列表。'));
    }).catch(function (e) {
      wrap.innerHTML = '';
      wrap.appendChild(el('div', 'error', e.message || '加载失败'));
    });
    return modal;
  }

  function openSettings() {
    var wrap = el('div');
    wrap.innerHTML =
      '<div class="settings-section">' +
      '<h4>速度限制 <span class="muted">（0 = 不限速，单位 KB/s）</span></h4>' +
      '<div class="field"><label>下载</label><input id="set-dl" type="number" min="0" step="1" value="0"></div>' +
      '<div class="field"><label>上传</label><input id="set-ul" type="number" min="0" step="1" value="0"></div>' +
      '<button id="save-limits" class="btn btn-primary btn-sm" type="button">保存</button>' +
      '</div>' +
      '<div class="settings-section">' +
      '<h4>API Key <span class="muted">（qB 5.2 / Sonarr）</span></h4>' +
      '<div class="key-row"><input id="api-key" readonly placeholder="未设置">' +
      '<button id="copy-key" class="btn btn-sm" type="button">复制</button></div>' +
      '<div class="hint" style="margin-top:6px;color:var(--muted);font-size:11px">' +
      '用于 Sonarr/Radarr 的 API Key 模式；轮换后旧 key 立即失效。</div>' +
      '<div style="margin-top:10px"><button id="rotate-key" class="btn btn-sm" type="button">轮换</button> ' +
      '<button id="delete-key" class="btn btn-sm btn-danger" type="button">删除</button></div>' +
      '</div>' +
      '<div class="settings-section">' +
      '<h4>账号</h4><dl class="kv">' +
      '<dt>用户名</dt><dd id="set-user">—</dd>' +
      '<dt>版本</dt><dd id="set-ver">—</dd>' +
      '</dl></div>' +
      '<div id="settings-error" class="error"></div>';

    var modal = openModal({ title: '设置', body: wrap, buttons: [{ label: '关闭' }] });

    Promise.all([apiJson('/transfer/info'), apiJson('/app/preferences'), api('/app/version')])
      .then(function (res) {
        var tr = res[0] || {};
        state.prefs = res[1] || {};
        $('set-dl').value = Math.round((tr.dl_rate_limit || 0) / 1024) || 0;
        $('set-ul').value = Math.round((tr.up_rate_limit || 0) / 1024) || 0;
        $('api-key').value = state.prefs.web_ui_api_key || '';
        $('set-user').textContent = state.prefs.web_ui_username || '—';
        $('set-ver').textContent = String(res[2] || '—').trim();
      })
      .catch(function (e) { $('settings-error').textContent = e.message || '加载失败'; });

    $('save-limits').addEventListener('click', function () {
      var dl = Math.max(0, parseInt($('set-dl').value, 10) || 0);
      var ul = Math.max(0, parseInt($('set-ul').value, 10) || 0);
      Promise.all([
        postForm('/transfer/setDownloadLimit', { limit: String(dl * 1024) }),
        postForm('/transfer/setUploadLimit', { limit: String(ul * 1024) })
      ]).then(function () { toast('速度限制已更新'); refresh(); })
        .catch(function (e) { toast(e.message || '保存失败', true); });
    });

    $('copy-key').addEventListener('click', function () {
      var input = $('api-key');
      if (!input.value) return;
      input.select();
      try {
        navigator.clipboard.writeText(input.value).then(function () { toast('API Key 已复制'); },
          function () { document.execCommand('copy'); toast('API Key 已复制'); });
      } catch (e) { document.execCommand('copy'); toast('API Key 已复制'); }
    });

    $('rotate-key').addEventListener('click', function () {
      if (!window.confirm('轮换后旧 API Key 立即失效，Sonarr 需要同步更新。继续？')) return;
      api('/app/rotateAPIKey', { method: 'POST' }).then(function (body) {
        var data = JSON.parse(body);
        state.prefs.web_ui_api_key = data.apiKey || '';
        $('api-key').value = data.apiKey || '';
        toast('已生成新的 API Key');
      }).catch(function (e) { toast(e.message || '轮换失败', true); });
    });

    $('delete-key').addEventListener('click', function () {
      if (!window.confirm('删除后 Sonarr 的 API Key 模式将不可用。继续？')) return;
      api('/app/deleteAPIKey', { method: 'POST' }).then(function () {
        state.prefs.web_ui_api_key = '';
        $('api-key').value = '';
        toast('API Key 已删除');
      }).catch(function (e) { toast(e.message || '删除失败', true); });
    });

    return modal;
  }

  function boot() {
    $('login-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var err = $('login-error');
      err.classList.add('hidden');
      var body = new URLSearchParams();
      body.set('username', $('username').value.trim());
      body.set('password', $('password').value);
      fetch('/api/v2/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        credentials: 'same-origin'
      }).then(function (res) {
        return res.text().then(function (text) { return { ok: res.ok, text: text }; });
      }).then(function (r) {
        if (r.ok && r.text.trim() === 'Ok.') {
          $('password').value = '';
          showApp();
        } else {
          err.textContent = '用户名或密码错误';
          err.classList.remove('hidden');
        }
      }).catch(function (e) {
        err.textContent = e.message || '登录失败';
        err.classList.remove('hidden');
      });
    });

    $('btn-add').addEventListener('click', openAdd);
    $('btn-add-empty').addEventListener('click', openAdd);
    $('btn-settings').addEventListener('click', openSettings);
    $('select-all').addEventListener('change', function () {
      var checked = $('select-all').checked;
      var rows = document.querySelectorAll('#rows tr[data-hash]');
      for (var i = 0; i < rows.length; i++) {
        var h = rows[i].getAttribute('data-hash');
        var box = rows[i].querySelector('.row-select');
        if (checked) state.selected[h] = true;
        else delete state.selected[h];
        if (box) box.checked = checked;
      }
      updateBatchBar();
    });
    $('batch-pause').addEventListener('click', function () { batchAction('pause'); });
    $('batch-resume').addEventListener('click', function () { batchAction('resume'); });
    $('batch-delete').addEventListener('click', openBatchDelete);
    $('batch-clear').addEventListener('click', clearSelection);
    $('btn-logout').addEventListener('click', function () {
      api('/auth/logout', { method: 'POST' }).catch(function () { /* ignore */ });
      showLogin();
    });

    $('tabs').addEventListener('click', function (e) {
      var tab = e.target.closest ? e.target.closest('.tab') : null;
      if (!tab) return;
      var tabs = $('tabs').querySelectorAll('.tab');
      for (var i = 0; i < tabs.length; i++) tabs[i].classList.remove('active');
      tab.classList.add('active');
      state.filter = tab.getAttribute('data-filter');
      render();
    });

    $('search').addEventListener('input', function (e) {
      state.query = e.target.value || '';
      render();
    });

    api('/app/version').then(function () {
      showApp();
    }).catch(function () {
      showLogin();
    });
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
