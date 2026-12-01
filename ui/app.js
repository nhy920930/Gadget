/* 试点界面逻辑：属性换算 + 修炼消耗 + 宠环 + 宝石成本 + 汇率换算 + 维护公告。

   与壳的通信全部走 bridge.call(cmd, args)：壳在 WebView2 里时是 chrome.webview.postMessage，
   直接用浏览器打开时退化成“预览模式”（纯计算仍可验证，文件与进程类命令会提示未接入）。 */

(function () {
    'use strict';

    // ---------------- 桥 ----------------

    var host = (window.chrome && window.chrome.webview) ? window.chrome.webview : null;
    var seq = 0;
    var pending = {};

    if (host) {
        host.addEventListener('message', function (e) {
            var m = e.data;
            if (!m || !pending[m.id]) { return; }
            var slot = pending[m.id];
            delete pending[m.id];
            if (m.ok) { slot.resolve(m.data); } else { slot.reject(new Error(m.error || '命令失败')); }
        });
    }

    var bridge = {
        live: !!host,
        call: function (cmd, args) {
            if (!host) { return Promise.reject(new Error('预览模式：未接入工具箱壳')); }
            var id = ++seq;
            return new Promise(function (resolve, reject) {
                pending[id] = { resolve: resolve, reject: reject };
                host.postMessage({ id: id, cmd: cmd, args: args || {} });
            });
        }
    };

    // 写同一份文件时排队：壳里的命令是并发跑的，连点会让旧快照比新快照晚落盘
    var writeChains = {};
    function writeFile(path, text) {
        var prev = writeChains[path] || Promise.resolve();
        var next = prev.then(function () { return bridge.call('fs.write', { path: path, text: text }); });
        writeChains[path] = next.catch(function () { });
        return next;
    }

    // 命令没做成（预览模式、文件不在、脚本报错）不该打断流程，需要结果的地方再单独判断
    function bridgeCall(cmd, args) {
        return bridge.call(cmd, args).catch(function () { });
    }

    // ---------------- 小工具 ----------------

    function $(id) { return document.getElementById(id); }

    function num(text) {
        var s = String(text == null ? '' : text).trim();
        if (s === '') { return null; }
        var v = Number(s);
        return isNaN(v) ? undefined : v;
    }

    function fmt(v, digits) {
        var d = typeof digits === 'number' ? digits : 2;
        return Number(v).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
    }

    var toastTimer = 0;
    function toast(msg, isErr) {
        var el = $('toast');
        el.textContent = msg;
        el.className = 'toast is-on' + (isErr ? ' err' : '');
        el.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            el.className = 'toast';
            el.hidden = true;
        }, 2600);
    }

    function setStatus(text) { $('statusText').textContent = text; }

    function p2(n) { return (n < 10 ? '0' : '') + n; }

    // 本地日期 → yyyy-mm-dd。不要用 toISOString：它按 UTC 算，晚上 8 点后会把日期拨到第二天。
    function isoDate(d) {
        return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
    }

    // yyyy-mm-dd → 本地零点的 Date；不是真实日历日期（2 月 30 日这类）返回 null
    function parseIsoDate(s) {
        var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? '' : s));
        if (!m) { return null; }
        var year = Number(m[1]);
        var month = Number(m[2]);
        var day = Number(m[3]);
        if (month < 1 || month > 12 || day < 1 || day > 31) { return null; }
        var d = new Date(year, month - 1, day);
        if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) { return null; }
        return d;
    }

    // ---------------- 主题 ----------------

    function applyTheme(name) {
        document.documentElement.setAttribute('data-theme', name);
        $('btnTheme').textContent = name === 'dark' ? '☾' : '☀';
        try { localStorage.setItem('tb.theme', name); } catch (e) { }
    }

    function initTheme() {
        var saved = null;
        try { saved = localStorage.getItem('tb.theme'); } catch (e) { }
        applyTheme(saved === 'light' ? 'light' : 'dark');
        $('btnTheme').addEventListener('click', function () {
            var cur = document.documentElement.getAttribute('data-theme');
            applyTheme(cur === 'dark' ? 'light' : 'dark');
        });
    }

    // ---------------- 外观（自定义背景 / 窗口图标） ----------------

    // 两个设置都存在 app\data\ui_look.txt 里，壳那边管理；背景图经第二个虚拟域名
    // （toolbox-data.local，映射到 app\data）拿 url，所以这里只记壳给的地址：刚启动和刚换完
    // 图走同一套画法。
    var look = { bg: '', bgUrl: '', icon: '' };

    function lookPaintBg() {
        if (look.bgUrl) {
            document.body.classList.add('has-bg');
            document.body.style.backgroundImage = 'url("' + look.bgUrl + '")';
        } else {
            document.body.classList.remove('has-bg');
            document.body.style.backgroundImage = '';
        }
    }

    function lookPaintNotes() {
        $('lookBgNote').textContent = look.bg ? '当前：' + look.bg : '默认渐变背景';
        $('lookIconNote').textContent = look.icon ? '当前：' + look.icon : '默认宝箱图标';
        // 恢复默认按钮一直摆在行里，没设过时置灰：功能看得见，只是没东西可恢复
        $('btnLookBgClear').disabled = !look.bg;
        $('btnLookIconClear').disabled = !look.icon;
        $('btnLookReset').disabled = !look.bg && !look.icon;
    }

    function lookTake(state) {
        if (!state) { return false; }
        look.bg = state.bg || '';
        look.bgUrl = state.bgUrl || '';
        look.icon = state.icon || '';
        lookPaintBg();
        lookPaintNotes();
        return true;
    }

    // 选图对话框在壳里开，取消时壳回 null：既不该弹错误，也不该动界面
    function lookCall(cmd, args, okMsg) {
        bridge.call(cmd, args || {}).then(function (state) {
            if (!lookTake(state) || !okMsg) { return; }
            toast(okMsg);
        }).catch(function (err) {
            toast(err.message || '外观设置失败', true);
        });
    }

    function initLook() {
        $('btnLook').addEventListener('click', function () { $('lookDlg').hidden = false; });
        $('btnLookClose').addEventListener('click', function () { $('lookDlg').hidden = true; });
        $('btnLookBgPick').addEventListener('click', function () {
            lookCall('look.pick', { what: 'bg' }, '背景已更换');
        });
        $('btnLookBgClear').addEventListener('click', function () {
            lookCall('look.clear', { what: 'bg' }, '背景已恢复默认');
        });
        $('btnLookIconPick').addEventListener('click', function () {
            lookCall('look.pick', { what: 'icon' }, '窗口图标已更换');
        });
        $('btnLookIconClear').addEventListener('click', function () {
            lookCall('look.clear', { what: 'icon' }, '窗口图标已恢复默认');
        });
        // 一次清掉背景与图标（已建好的桌面快捷方式也跟着改回启动程序的图标）
        $('btnLookReset').addEventListener('click', function () {
            lookCall('look.reset', {}, '已恢复默认外观');
        });
        $('btnLookShortcut').addEventListener('click', function () {
            bridge.call('look.shortcut', {}).then(function () {
                toast('桌面快捷方式已创建');
            }).catch(function (err) {
                toast(err.message || '桌面快捷方式创建失败', true);
            });
        });
        lookPaintNotes();
        if (!bridge.live) { return; }
        bridge.call('look.get').then(lookTake).catch(function () { });
    }

    // ---------------- 手机版（局域网共享） ----------------

    // 壳里有个只读小服务（18733 起），手机连同一个 WiFi 扫码就能打开移动版。
    // 这里只负责画地址和二维码：状态每次向壳要，页面里不记“上回开没开”。
    var share = { running: false, port: 0, urls: [], pick: 0, error: '' };

    // 一台机器可能同时有有线、无线两个地址：默认第一个，其余做成可点的胶囊
    function shareUrl() {
        if (!share.running || !share.urls.length) { return ''; }
        return share.urls[Math.min(share.pick, share.urls.length - 1)];
    }

    function shareRender() {
        var url = shareUrl();
        $('shareBody').hidden = !url;
        $('shareOff').hidden = !!url;
        $('btnShareCopy').disabled = !url;
        $('btnShareOpen').disabled = !url;
        $('btnShareStop').hidden = !url;
        if (!url) {
            $('shareOff').textContent = share.error || '共享没有开起来';
            return;
        }
        $('shareUrl').textContent = url;
        $('shareNote').textContent = share.urls.length > 1
            ? '端口 ' + share.port + '；这台机器有多个地址，点下面的换一个。'
            : '端口 ' + share.port + '；关掉工具箱窗口共享就停。';

        var chips = '';
        if (share.urls.length > 1) {
            share.urls.forEach(function (u, i) {
                chips += '<button class="share-chip' + (u === url ? ' on' : '') + '" data-idx="' + i + '">' +
                    u.replace(/^http:\/\//, '') + '</button>';
            });
        }
        $('shareChips').innerHTML = chips;
        $('shareChips').hidden = !chips;

        $('shareQr').hidden = false;
        try {
            Qr.draw($('shareQr'), url, 148);
        } catch (e) {
            // 地址太长 / 编码器抛错时不能让弹窗空着：地址文本还在，手输也能用
            $('shareQr').hidden = true;
        }
    }

    function shareTake(state) {
        share.running = !!(state && state.running);
        share.port = (state && state.port) || 0;
        share.urls = (state && state.urls) || [];
        share.error = '';
        if (share.pick >= share.urls.length) { share.pick = 0; }
        shareRender();
    }

    function shareFail(msg) {
        // 壳不认这条命令：页面已经换新、正在跑的 Toolbox.exe 还是旧版（没换成 / 从旧包启动的）。
        // 英文的 "unknown command: share.start" 对玩家没用，换成照着做就行的提示。
        if (/unknown command/i.test(msg || '')) {
            msg = '当前启动程序还是旧版，不认识共享功能：先关掉工具箱，用最新包里的 Toolbox.exe 重新打开（或重新打包后再试）。';
        }
        share.running = false;
        share.urls = [];
        share.error = msg;
        shareRender();
    }

    function shareStart() {
        if (!bridge.live) { shareFail('预览模式：接上工具箱壳才能让手机访问'); return; }
        bridge.call('share.start').then(shareTake).catch(function (err) {
            shareFail(err.message || '共享没开起来');
        });
    }

    function initShare() {
        $('btnShare').addEventListener('click', function () {
            $('shareDlg').hidden = false;
            shareStart();
        });
        $('btnShareClose').addEventListener('click', function () { $('shareDlg').hidden = true; });
        $('shareChips').addEventListener('click', function (e) {
            var chip = e.target && e.target.closest ? e.target.closest('.share-chip') : null;
            if (!chip) { return; }
            share.pick = Number(chip.dataset.idx) || 0;
            shareRender();
        });
        $('btnShareCopy').addEventListener('click', function () {
            var url = shareUrl();
            if (!url) { return; }
            bridge.call('clip.text', { text: url }).then(function () {
                toast('地址已复制：' + url);
            }).catch(function () {
                toast('复制被拦截，地址：' + url, true);
            });
        });
        $('btnShareOpen').addEventListener('click', function () {
            var url = shareUrl();
            if (!url) { return; }
            bridge.call('shell.open', { target: url }).catch(function () { toast('打不开浏览器', true); });
        });
        // 停掉以后不再自动重开：想继续用就关掉弹窗再点一次「手机版」
        $('btnShareStop').addEventListener('click', function () {
            bridge.call('share.stop').then(function (state) {
                shareTake(state);
                share.error = '共享已停止，手机现在打不开了；下次点「手机版」会重新开。';
                shareRender();
                toast('共享已停止');
            }).catch(function (err) {
                toast(err.message || '停止共享失败', true);
            });
        });
        shareRender();
    }

    // ---------------- 窗口 ----------------

    function initWindow() {
        var bar = $('titlebar');

        // 无边框窗口的八向缩放条：系统命中测试到不了窗体（客户区被 WebView2 占满），
        // 所以最外 5px 的拖拽由页面接住，按下就请壳走它自己的缩放循环。
        var edges = $('winEdges');
        if (edges) {
            if (!bridge.live) {
                document.body.classList.add('no-shell');
            } else {
                edges.addEventListener('mousedown', function (e) {
                    var strip = e.target.closest('[data-hit]');
                    if (!strip || e.button !== 0) { return; }
                    e.preventDefault();
                    bridge.call('win.resize', { hit: Number(strip.dataset.hit) }).catch(function () { });
                });
            }
        }

        // 标题栏自己管鼠标：按下先记位置，拖过 4px 才交给壳去移动窗口——不然双击永远到不了页面
        // （第一次按下就会进原生拖动循环，第二次按下的 mouseup 被它吞掉，dblclick 不再触发）。
        var press = null;
        bar.addEventListener('mousedown', function (e) {
            if (e.button !== 0) { return; }
            if (e.target.closest('.titlebar-actions')) { return; }
            var now = Date.now();
            if (press && now - press.t < 420 && Math.abs(e.clientX - press.x) < 6 && Math.abs(e.clientY - press.y) < 6) {
                press = null;
                toggleMax();
                return;
            }
            press = { x: e.clientX, y: e.clientY, t: now, moved: false };
        });
        bar.addEventListener('mousemove', function (e) {
            if (!press || press.moved) { return; }
            if (Math.abs(e.clientX - press.x) < 4 && Math.abs(e.clientY - press.y) < 4) { return; }
            press.moved = true;
            bridge.call('win.drag').catch(function () { });
        });
        bar.addEventListener('mouseup', function () { press = null; });
        bar.addEventListener('mouseleave', function () { if (press && !press.moved) { press = null; } });

        var maxed = false;
        function paintMax() {
            $('btnMax').textContent = maxed ? '❐' : '▢';
            $('btnMax').title = maxed ? '还原' : '最大化';
            document.body.classList.toggle('is-max', maxed);
        }
        function toggleMax() {
            bridge.call('win.max').then(function (m) {
                maxed = !!m;
                paintMax();
            }).catch(function () { });
        }
        $('btnMax').addEventListener('click', toggleMax);

        // 系统拖动 / 双击之后页面拿不到 mouseup，回到前台时向壳对一次真实状态
        function syncMax() {
            bridge.call('win.state').then(function (s) {
                maxed = !!(s && s.max);
                paintMax();
            }).catch(function () { });
        }
        window.addEventListener('focus', syncMax);
        syncMax();

        $('btnMin').addEventListener('click', function () { bridge.call('win.minimize').catch(function () { }); });
        $('btnClose').addEventListener('click', function () { bridge.call('win.close').catch(function () { window.close(); }); });
        // 神器攻略已经搬进新界面，这里只留一个去经典版的入口（老界面还有未搬完的模块）
        $('btnClassic').addEventListener('click', function () {
            bridge.call('app.classic').then(function (opened) {
                if (opened) { setStatus('已打开经典版界面'); }
                else { toast('没找到经典版：app\\ 下没有 .hta', true); }
            }).catch(function (e) {
                toast(e.message || '当前环境打不开经典版', true);
            });
        });
    }

    // ---------------- 标签页 ----------------

    function initTabs() {
        var tabs = Array.prototype.slice.call(document.querySelectorAll('.tab'));
        tabs.forEach(function (tab) {
            tab.addEventListener('click', function () {
                tabs.forEach(function (t) { t.classList.toggle('is-active', t === tab); });
                Array.prototype.forEach.call(document.querySelectorAll('.pane'), function (p) {
                    p.classList.toggle('is-active', p.id === 'pane-' + tab.dataset.pane);
                });
                var box = document.querySelector('.content');
                if (box) { box.scrollTop = 0; }
            });
        });
    }

    // ---------------- 属性换算（武器 / 装备） ----------------

    // 种族系数照抄 HTA：力量→伤害、耐力→防御、体质→气血各一个系数
    var RACE = {
        human: { name: '人族', dmg: 0.67, def: 1.5, hp: 5 },
        immortal: { name: '仙族', dmg: 0.57, def: 1.6, hp: 4.5 },
        demon: { name: '魔族', dmg: 0.77, def: 1.4, hp: 6 }
    };

    var ATTR_FIELDS = [
        { key: 'str', id: 'attrStr', label: '力' },
        { key: 'mag', id: 'attrMag', label: '魔' },
        { key: 'con', id: 'attrCon', label: '体' },
        { key: 'end', id: 'attrEnd', label: '耐' },
        { key: 'agi', id: 'attrAgi', label: '敏' }
    ];

    var STATS = [
        { key: 'damage', label: '伤害' },
        { key: 'spirit', label: '法伤' },
        { key: 'defense', label: '防御' },
        { key: 'hp', label: '气血' },
        { key: 'speed', label: '速度' }
    ];

    var attr = { kind: 'weapon', race: 'immortal', max: 10, items: [] };

    function attrKindName() { return attr.kind === 'weapon' ? '武器' : '装备'; }

    // 必填的基础属性：空着或不是数字都返回 null，由调用方决定提示什么
    function readRequired(id) {
        var v = num($(id).value);
        return (v === null || v === undefined) ? null : v;
    }

    function readOptional(id) {
        var v = num($(id).value);
        return (v === null || v === undefined) ? 0 : v;
    }

    // 与 HTA 的 CalculateAttributes 一一对应
    function computeAttr(kind, coeff, base, hit, a) {
        var spirit = a.str * 0.4 + a.mag * 0.7 + a.end * 0.2 + a.con * 0.3;
        var damage = a.str * coeff.dmg;
        var defense = a.end * coeff.def;
        if (kind === 'weapon') {
            damage = hit / 3 + (base + a.str * coeff.dmg);
            spirit = base / 4 + spirit;
        } else {
            defense = base + defense;
        }
        return {
            damage: damage,
            spirit: spirit,
            defense: defense,
            hp: a.con * coeff.hp,
            speed: a.con * 0.1 + a.end * 0.1 + a.str * 0.1 + a.agi * 0.7
        };
    }

    function attrDescription(kind, coeff, base, hit, a) {
        var s = (kind === 'weapon' ? '武器 ' : '装备 ') + coeff.name;
        s += kind === 'weapon' ? ' 伤害:' + base + ' 命中:' + hit : ' 防御:' + base;
        ATTR_FIELDS.forEach(function (f) {
            if (a[f.key] !== 0) { s += ' ' + f.label + ':' + a[f.key]; }
        });
        return s;
    }

    function nowTime() {
        var d = new Date();
        return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
    }

    function renderAttrStats(result) {
        var html = '';
        STATS.forEach(function (s, i) {
            html += '<div class="stat' + (i === 0 ? ' first' : '') + '">' +
                '<div class="stat-label">' + s.label + '</div>' +
                '<div class="stat-value">' + fmt(result[s.key], 2) + '</div></div>';
        });
        $('attrStats').innerHTML = html;
    }

    // 最新的在最上面；超过“保留条数”就从尾部（最旧）丢
    function renderAttrHistory() {
        var rows = '';
        attr.items.forEach(function (it, i) {
            rows += '<tr><td class="num">' + it.time + '</td><td class="desc">' + it.desc + '</td>';
            STATS.forEach(function (s) { rows += '<td class="num">' + fmt(it.result[s.key], 2) + '</td>'; });
            rows += '<td><button class="btn ghost tiny" data-idx="' + i + '">删</button></td></tr>';
        });
        $('attrTable').tBodies[0].innerHTML = rows;
        $('attrHistoryCard').hidden = attr.items.length === 0;
    }

    function trimAttrHistory() {
        while (attr.items.length > attr.max) { attr.items.pop(); }
    }

    function calcAttr() {
        var kind = attr.kind;
        var base = readRequired(kind === 'weapon' ? 'attrDmg' : 'attrDef');
        if (base === null) {
            var msg = kind === 'weapon' ? '请输入武器伤害！' : '请输入装备防御！';
            toast(msg, true);
            $(kind === 'weapon' ? 'attrDmg' : 'attrDef').focus();
            return;
        }
        var hit = 0;
        if (kind === 'weapon') {
            hit = readRequired('attrHit');
            if (hit === null) { toast('请输入武器命中！', true); $('attrHit').focus(); return; }
        }

        var coeff = RACE[attr.race] || RACE.immortal;
        var values = {};
        ATTR_FIELDS.forEach(function (f) { values[f.key] = readOptional(f.id); });

        var result = computeAttr(kind, coeff, base, hit, values);
        var desc = attrDescription(kind, coeff, base, hit, values);

        renderAttrStats(result);
        $('attrResultNote').textContent = desc;
        $('attrResultCard').hidden = false;

        attr.items.unshift({ time: nowTime(), desc: desc, result: result });
        trimAttrHistory();
        renderAttrHistory();
        setStatus(attrKindName() + '换算完成：伤害 ' + fmt(result.damage, 2) + '，法伤 ' + fmt(result.spirit, 2));
    }

    // 武器要伤害 + 命中，装备只要防御，按钮文案跟着变
    function applyAttrKind() {
        var weapon = attr.kind === 'weapon';
        $('fieldDmg').hidden = !weapon;
        $('fieldHit').hidden = !weapon;
        $('fieldDef').hidden = weapon;
        $('btnAttrCalc').textContent = '计算' + attrKindName() + '属性';
    }

    function initAttr() {
        $('attrKind').addEventListener('change', function () {
            attr.kind = this.value === 'equip' ? 'equip' : 'weapon';
            applyAttrKind();
        });
        $('attrRace').addEventListener('change', function () {
            attr.race = RACE[this.value] ? this.value : 'immortal';
        });
        $('btnAttrCalc').addEventListener('click', calcAttr);
        ['attrDmg', 'attrHit', 'attrDef', 'attrStr', 'attrMag', 'attrCon', 'attrEnd', 'attrAgi'].forEach(function (id) {
            $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') { calcAttr(); } });
        });
        $('attrHistMax').addEventListener('change', function () {
            attr.max = Number(this.value) || 10;
            trimAttrHistory();
            renderAttrHistory();
        });
        $('btnAttrClearHist').addEventListener('click', function () {
            attr.items = [];
            renderAttrHistory();
            setStatus('历史记录已清空');
        });
        $('attrTable').addEventListener('click', function (e) {
            var btn = e.target.closest('button[data-idx]');
            if (!btn) { return; }
            attr.items.splice(Number(btn.dataset.idx), 1);
            renderAttrHistory();
        });
        applyAttrKind();
    }

    // ---------------- 修炼消耗 ----------------

    // 照抄 HTA 的 xiuTypes：后两个数是每次修炼“正常模式 / 免资材模式”的单价（万梦幻币）
    var XIU_TYPES = {
        attack: { name: '攻击修炼', coinN: 3, coinF: 4.5 },
        magic: { name: '法术修炼', coinN: 3, coinF: 4.5 },
        hunt: { name: '猎术修炼', coinN: 3, coinF: 4.5 },
        defend: { name: '防御修炼', coinN: 2, coinF: 3.5 },
        resist: { name: '抗法修炼', coinN: 2, coinF: 3.5 },
        pet: { name: '召唤兽修炼', coinN: 0, coinF: 0 }
    };
    var XIU_FRUIT_EXP = 150;          // 每颗修炼果的经验
    var XIU_HUNDRED_RING_EXP = 760;   // 召唤兽修炼百环的经验
    var XIU_PILL_EXP = 0.5;           // 九转金丹每点品质换多少经验
    var COIN_PER_WAN = 10000;

    var xiu = { type: 'attack' };

    // 升到 lv 级要多少修炼经验
    function xiuExpForLv(lv) { return (lv * lv + lv * 3 + 11) * 10; }

    // 每升一级都要跨过那一级的经验，再加上目标与当前经验的差
    function xiuNeedExp(curLv, tgtLv, curExp, tgtExp) {
        var need = tgtExp - curExp;
        for (var lv = curLv + 1; lv <= tgtLv; lv++) { need += xiuExpForLv(lv); }
        return need;
    }

    // HTA 的 FmtAmount：整数不带小数，非整数留 1 位
    function fmtAmount(v) {
        return Math.abs(v - Math.round(v)) < 1e-9 ? fmt(v, 0) : fmt(v, 1);
    }

    // 等级 / 经验这类整数输入：空着返回 empty，非整数或越界 ok = false
    function readXiuInt(id, min, max) {
        var raw = String($(id).value).trim();
        if (raw === '') { return { ok: true, empty: true, value: 0 }; }
        if (!/^\d+$/.test(raw)) { return { ok: false, empty: false, value: 0 }; }
        var v = Number(raw);
        if (v < min || v > max) { return { ok: false, empty: false, value: 0 }; }
        return { ok: true, empty: false, value: v };
    }

    // 选填的正数（金丹价格 / 品质、修炼果价格）：空着按 0，表示不算这一项
    function readXiuPositive(id) {
        var raw = String($(id).value).trim();
        if (raw === '') { return { ok: true, value: 0 }; }
        var v = num(raw);
        if (v === null || v === undefined || v <= 0) { return { ok: false, value: 0 }; }
        return { ok: true, value: v };
    }

    function xiuFail(msg, id) {
        toast(msg, true);
        if (id) { $(id).focus(); }
    }

    // 与 HTA 的 CalculateXiuPlan 一一对应（次数、颗数、百环全部向上取整）
    function xiuPlan(type, curLv, tgtLv, curExp, tgtExp, jiuPrice, jiuQuality, guoPrice) {
        var info = XIU_TYPES[type] || XIU_TYPES.attack;
        var needExp = xiuNeedExp(curLv, tgtLv, curExp, tgtExp);
        var times = Math.ceil(needExp / 10);
        var jiuTotal = needExp / XIU_PILL_EXP;   // 总品质 = 还需经验 × 2
        var jiuCount = 0;
        if (jiuQuality > 0) {
            jiuCount = Math.ceil(needExp / (jiuQuality * XIU_PILL_EXP));
            jiuTotal = jiuCount * jiuQuality;
        }
        var guoCount = Math.ceil(needExp / XIU_FRUIT_EXP);
        return {
            needExp: needExp,
            times: times,
            materials: times * 5,
            coinN: times * info.coinN,
            coinF: times * info.coinF,
            contrib: tgtLv * 150,
            baiHuan: Math.ceil(needExp / XIU_HUNDRED_RING_EXP),
            guoCount: guoCount,
            guoCoin: guoCount * guoPrice,
            jiuCount: jiuCount,
            jiuTotal: jiuTotal,
            jiuCoin: jiuTotal * jiuPrice / COIN_PER_WAN
        };
    }

    function xiuTile(label, value, note) {
        return '<div class="stat"><div class="stat-label">' + label + '</div>' +
            '<div class="stat-value">' + value + '</div>' +
            (note ? '<div class="stat-note">' + note + '</div>' : '') + '</div>';
    }

    function renderXiu(ctx, plan) {
        var html = '';
        if (ctx.type === 'pet') {
            html += xiuTile('还需修炼经验', fmt(plan.needExp, 0) + ' 点');
            html += xiuTile('修炼百环', fmt(plan.baiHuan, 0) + ' 次', '每百环约 760 点');
            html += xiuTile('修炼果', fmt(plan.guoCount, 0) + ' 个', '每颗 150 点');
            html += xiuTile('修炼果花费', ctx.guoPrice > 0 ? fmtAmount(plan.guoCoin) + ' 万' : '—',
                ctx.guoPrice > 0 ? '单价 ' + fmtAmount(ctx.guoPrice) + ' 万 / 颗' : '填单价才算');
        } else {
            html += xiuTile('还需修炼经验', fmt(plan.needExp, 0) + ' 点',
                plan.times === 0 ? '已达到目标进度' : '每次修炼 10 点');
            html += xiuTile('修炼次数', fmt(plan.times, 0) + ' 次');
            html += xiuTile('正常模式', fmtAmount(plan.coinN) + ' 万', '另耗 ' + fmt(plan.materials, 0) + ' 点资材');
            html += xiuTile('免资材模式', fmtAmount(plan.coinF) + ' 万', '不消耗资材');
            html += xiuTile('帮派贡献', fmt(plan.contrib, 0) + ' 点', '至少；目标等级 × 150');
        }
        $('xiuStats').innerHTML = html;

        // 九转金丹只在人物修炼、且填了价格或品质时给一行明细
        var jiu = $('xiuJiu');
        if (ctx.type !== 'pet' && (ctx.jiuPrice > 0 || ctx.jiuQuality > 0)) {
            var s = '九转金丹：' + fmt(plan.jiuTotal, 0) + ' 品质';
            if (ctx.jiuQuality > 0) { s += '（' + fmt(plan.jiuCount, 0) + ' 颗 × ' + fmtAmount(ctx.jiuQuality) + ' 品）'; }
            if (ctx.jiuPrice > 0) { s += '，约 ' + fmtAmount(plan.jiuCoin) + ' 万梦幻币'; }
            jiu.textContent = s;
            jiu.hidden = false;
        } else {
            jiu.textContent = '';
            jiu.hidden = true;
        }

        $('xiuResultNote').textContent = XIU_TYPES[ctx.type].name + ' · ' + ctx.curLv + ' 级（' +
            fmt(ctx.curExp, 0) + ' 经验） → ' + ctx.tgtLv + ' 级（' + fmt(ctx.tgtExp, 0) + ' 经验）';
        $('xiuResultCard').hidden = false;
        setStatus(ctx.type === 'pet'
            ? '召唤兽修炼：还需 ' + fmt(plan.needExp, 0) + ' 点，约 ' + fmt(plan.baiHuan, 0) + ' 百环'
            : '修炼完成：还需 ' + fmt(plan.needExp, 0) + ' 点，共 ' + fmt(plan.times, 0) + ' 次');
    }

    function calcXiu() {
        var type = xiu.type;

        var curLvIn = readXiuInt('xiuCurLv', 0, 25);
        if (curLvIn.empty) { xiuFail('请输入当前修炼等级（0-25 的整数）', 'xiuCurLv'); return; }
        if (!curLvIn.ok) { xiuFail('当前修炼等级要填 0-25 的整数', 'xiuCurLv'); return; }

        var curExpIn = readXiuInt('xiuCurExp', 0, 2147483647);
        if (!curExpIn.ok) { xiuFail('当前经验必须为非负整数（不填默认按 0 算）', 'xiuCurExp'); return; }

        var tgtLvIn = readXiuInt('xiuTgtLv', 0, 25);
        if (tgtLvIn.empty) { xiuFail('请输入目标修炼等级（0-25 的整数）', 'xiuTgtLv'); return; }
        if (!tgtLvIn.ok) { xiuFail('目标修炼等级要填 0-25 的整数', 'xiuTgtLv'); return; }
        if (tgtLvIn.value < curLvIn.value) { xiuFail('目标修炼等级不能低于当前修炼等级', 'xiuTgtLv'); return; }

        var tgtExpIn = readXiuInt('xiuTgtExp', 0, 2147483647);
        if (!tgtExpIn.ok) { xiuFail('目标经验必须为非负整数（不填默认按 0 算）', 'xiuTgtExp'); return; }

        var jiuPrice = 0;
        var jiuQuality = 0;
        var guoPrice = 0;
        if (type === 'pet') {
            var guo = readXiuPositive('xiuGuoPrice');
            if (!guo.ok) { xiuFail('修炼果价格必须为大于 0 的数字（不填则不计算总成本）', 'xiuGuoPrice'); return; }
            guoPrice = guo.value;
        } else {
            var jp = readXiuPositive('xiuJiuPrice');
            if (!jp.ok) { xiuFail('九转金丹每品质价格必须为大于 0 的数字（不填则不计算金丹）', 'xiuJiuPrice'); return; }
            var jq = readXiuPositive('xiuJiuQuality');
            if (!jq.ok) { xiuFail('九转金丹品质必须为大于 0 的数字（不填则不计算金丹）', 'xiuJiuQuality'); return; }
            jiuPrice = jp.value;
            jiuQuality = jq.value;
        }

        var curLv = curLvIn.value;
        var tgtLv = tgtLvIn.value;
        var curExp = curExpIn.value;
        var tgtExp = tgtExpIn.value;

        // 经验已经够升级了却还挂着旧等级，算出来的次数会多一截，先让玩家改等级
        if (curLv < 25 && curExp >= xiuExpForLv(curLv + 1)) {
            xiuFail('当前经验已达到升 ' + (curLv + 1) + ' 级所需（' + fmt(xiuExpForLv(curLv + 1), 0) + ' 点），请先调整当前等级', 'xiuCurLv');
            return;
        }
        if (tgtLv < 25 && tgtExp >= xiuExpForLv(tgtLv + 1)) {
            xiuFail('目标经验已达到升 ' + (tgtLv + 1) + ' 级所需（' + fmt(xiuExpForLv(tgtLv + 1), 0) + ' 点），请调整目标等级', 'xiuTgtLv');
            return;
        }

        var plan = xiuPlan(type, curLv, tgtLv, curExp, tgtExp, jiuPrice, jiuQuality, guoPrice);
        if (plan.needExp < 0) { toast('当前修炼进度已达到目标', true); return; }
        renderXiu({
            type: type, curLv: curLv, tgtLv: tgtLv, curExp: curExp, tgtExp: tgtExp,
            jiuPrice: jiuPrice, jiuQuality: jiuQuality, guoPrice: guoPrice
        }, plan);
    }

    // 召唤兽修炼不消耗人物修炼的梦幻币，也没有帮贡，换修炼果价格输入
    function applyXiuType() {
        var pet = xiu.type === 'pet';
        $('fieldJiuPrice').hidden = pet;
        $('fieldJiuQuality').hidden = pet;
        $('fieldGuo').hidden = !pet;
        $('xiuHint').textContent = pet
            ? '等级填 0-25 的整数，经验选填（留空按 0 算）；召唤兽修炼按每百环约 760 点、每颗修炼果 150 点折算。'
            : '等级填 0-25 的整数，经验选填（留空按 0 算）；九转金丹每颗经验 = 品质 × 0.5，填了价格才折算梦幻币。';
    }

    function initXiu() {
        $('xiuType').addEventListener('change', function () {
            xiu.type = XIU_TYPES[this.value] ? this.value : 'attack';
            applyXiuType();
        });
        $('btnXiuCalc').addEventListener('click', calcXiu);
        ['xiuCurLv', 'xiuCurExp', 'xiuTgtLv', 'xiuTgtExp', 'xiuJiuPrice', 'xiuJiuQuality', 'xiuGuoPrice']
            .forEach(function (id) {
                $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') { calcXiu(); } });
            });
        applyXiuType();
    }

    // ---------------- 宠环任务（计数 + 成本） ----------------

    // 任务名与积分照抄 HTA 的 petTaskNames / 任务表（上交召唤兽是倒扣分项）
    var PET_TASKS = [
        { name: '找人', pt: 1 },
        { name: '乐器', pt: 4 },
        { name: '60 级装备', pt: 2 },
        { name: '花', pt: 4 },
        { name: '1 级家具', pt: 2 },
        { name: '80 级装备', pt: 5 },
        { name: '三级药', pt: 2 },
        { name: '2 级家具', pt: 5 },
        { name: '烹饪', pt: 2 },
        { name: '非指定变异召唤兽', pt: 5 },
        { name: '70 级装备', pt: 3 },
        { name: '指定变异召唤兽', pt: 10 },
        { name: '上交非变异召唤兽', pt: -15 }
    ];
    var PET_CHAR_COUNT = 5;

    // 卡片显示顺序：同类归到一起（找人 / 花 / 乐器 / 烹饪 / 三级药 / 家具 / 装备按等级 / 召唤兽 / 上交）。
    // 只影响排版：PET_TASKS 的下标同时是历史文件次数列与明细序号的位置，绝对不能重排。
    var PET_ORDER = [0, 3, 1, 8, 6, 4, 7, 2, 10, 5, 11, 9, 12];

    // 与经典版共用两个文件：
    //   pet_run.txt          进行中的这一轮（run/start/days/fday/f*/c*/d*/t*，经典版 PetLoadRun 读得懂）；
    //   pet_cost_history.txt 每天一行的历史快照（date|号|次数CSV|明细CSV|累计成本，双端通用）。
    // 旧版新界面只写 pet_counts.txt；第一次启动会把它当成“今天开的一轮”接过来，之后不再使用。
    var PET_RUN = 'app/data/pet_run.txt';
    var PET_LEGACY = 'app/data/pet_counts.txt';
    var PET_HIST = 'app/data/pet_cost_history.txt';

    var pet = {
        char: 0, useCost: true, undo: false, chars: [], dlgTask: -1,
        runId: '', runStart: '', runDays: '',
        frozenDay: '', frozen: [],
        hist: { text: '', days: {}, order: [] }, histReady: false, histBad: false, histWarn: false,
        calYear: 0, calMonth: 0, selDate: ''
    };

    function petBlank() {
        var c = { counts: [], cost: 0, stack: [] };
        for (var i = 0; i < PET_TASKS.length; i++) { c.counts.push(0); }
        return c;
    }

    function petInitData() {
        pet.chars = [];
        pet.frozen = [];
        for (var i = 0; i < PET_CHAR_COUNT; i++) {
            pet.chars.push(petBlank());
            pet.frozen.push(false);
        }
        pet.frozenDay = '';
    }

    function petCharName(i) { return (i + 1) + '号'; }

    function petCharTotal(c) {
        var n = 0;
        for (var i = 0; i < c.counts.length; i++) { n += c.counts[i]; }
        return n;
    }

    // 这一号计算区里还有没有东西（次数、成本、撤销栈任一非空）
    function petCharHasData(c) {
        if (!c || c.cost > 0 || c.stack.length > 0) { return !!(c && (c.cost > 0 || c.stack.length > 0)); }
        for (var i = 0; i < c.counts.length; i++) { if (c.counts[i] > 0) { return true; } }
        return false;
    }

    // 成本写文件/交换用：最多两位小数、去掉尾零，不带千分位
    function petFmtPlain(v) {
        var n = Math.round(Number(v) * 100) / 100;
        if (!isFinite(n)) { n = 0; }
        var s = n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
        return s === '-0' ? '0' : s;
    }

    function petShortDate(s) { return s && s.length >= 10 ? s.slice(5) : s; }

    function petDateCn(s) {
        var d = parseIsoDate(s);
        if (!d) { return s; }
        return (d.getMonth() + 1) + '月' + d.getDate() + '日（周' + '日一二三四五六'.charAt(d.getDay()) + '）';
    }

    // 两个日期相差几个日历日（按本地零点算，避免夏令时把 24 小时算歪）
    function petDayDiff(from, to) {
        var a = parseIsoDate(from);
        var b = parseIsoDate(to);
        if (!a || !b) { return 0; }
        return Math.round((b.getTime() - a.getTime()) / 86400000);
    }

    function petValidInt(text, max) {
        return /^\d+$/.test(String(text)) && Number(text) <= max;
    }

    // 明细："任务序号:成本" 的逗号串（历史文件与撤销栈共用这一种写法）
    function petParseDetails(text) {
        var out = [];
        if (String(text) === '') { return out; }
        String(text).split(',').forEach(function (item) {
            var f = item.split(':');
            if (f.length !== 2) { throw '明细须为“任务序号:成本”格式'; }
            if (!petValidInt(f[0], PET_TASKS.length - 1)) { throw '明细任务序号须为 0~12'; }
            if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(f[1])) { throw '明细成本须为数字'; }
            out.push([Number(f[0]), Number(f[1])]);
        });
        return out;
    }

    // 一行历史：date|号|13 项次数|明细|累计成本
    function petParseLine(line) {
        var f = String(line).split('|');
        if (f.length !== 5) { throw '须有 5 个竖线分隔的字段'; }
        var date = f[0].trim();
        if (!parseIsoDate(date)) { throw '日期须为真实的 yyyy-mm-dd 日期'; }
        if (!petValidInt(f[1], PET_CHAR_COUNT - 1)) { throw '号字段须为 0~4'; }
        var cs = f[2].split(',');
        if (cs.length !== PET_TASKS.length) { throw '次数字段须为 13 项'; }
        var counts = [];
        for (var i = 0; i < cs.length; i++) {
            if (!petValidInt(cs[i], 2147483647)) { throw '次数须为 0 以上的整数'; }
            counts.push(Number(cs[i]));
        }
        var details = petParseDetails(f[3]);
        var totalText = f[4].replace(/,/g, '').trim();
        if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(totalText)) { throw '累计成本须为数字'; }
        var ch = Number(f[1]);
        return {
            date: date, char: ch, counts: counts, details: details, total: Number(totalText),
            line: date + '|' + ch + '|' + counts.join(',') + '|' + f[3] + '|' + petFmtPlain(Number(totalText))
        };
    }

    function petHistBlank() { return { text: '', days: {}, order: [] }; }

    function petParseHist(text) {
        var h = petHistBlank();
        var src = String(text == null ? '' : text);
        var lines = src.split(/\r?\n/);
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (line === '') { continue; }
            var rec;
            try { rec = petParseLine(line); }
            catch (e) { throw '第 ' + (i + 1) + ' 行：' + e; }
            if (!h.days[rec.date]) { h.days[rec.date] = []; h.order.push(rec.date); }
            h.days[rec.date].push(rec);
        }
        h.text = src;
        return h;
    }

    function petHistText(h) {
        var parts = [];
        h.order.forEach(function (d) {
            (h.days[d] || []).forEach(function (r) { parts.push(r.line); });
        });
        return parts.length ? parts.join('\r\n') + '\r\n' : '';
    }

    function petMap(text) {
        var map = {};
        String(text == null ? '' : text).split(/\r?\n/).forEach(function (line) {
            var p = line.indexOf('=');
            if (p > 0) { map[line.slice(0, p)] = line.slice(p + 1); }
        });
        return map;
    }

    function petStackFrom(text) {
        var stack = [];
        String(text == null ? '' : text).split(',').forEach(function (pair) {
            var f = pair.split(':');
            var t = Number(f[0]);
            var v = Number(f[1]);
            if (t >= 0 && t < PET_TASKS.length && isFinite(v)) { stack.push({ task: t, cost: v }); }
        });
        return stack;
    }

    function renderPetChars() {
        var html = '';
        for (var i = 0; i < PET_CHAR_COUNT; i++) {
            html += '<button class="seg-btn' + (i === pet.char ? ' is-on' : '') + '" data-char="' + i +
                '" role="button">' + petCharName(i) + '</button>';
        }
        $('petChars').innerHTML = html;
    }

    function renderPetTasks() {
        var c = pet.chars[pet.char];
        var html = '';
        PET_ORDER.forEach(function (i) {
            var t = PET_TASKS[i];
            html += '<div class="pet-task' + (t.pt < 0 ? ' minus' : '') + '" data-task="' + i + '">' +
                '<div class="pet-task-head"><span class="pet-task-name">' + t.name + '</span>' +
                '<span class="pet-task-pt">' + t.pt + ' 分</span></div>' +
                '<div class="pet-task-body">' +
                '<button class="pet-step" data-act="sub"' + (pet.undo ? '' : ' hidden') + '>-</button>' +
                '<span class="pet-count">' + c.counts[i] + '</span>' +
                '<button class="pet-step plus" data-act="add">+</button>' +
                '</div></div>';
        });
        $('petTasks').innerHTML = html;
    }

    function renderPetStats() {
        var c = pet.chars[pet.char];
        var allCount = 0;
        var allCost = 0;
        pet.chars.forEach(function (x) {
            allCount += petCharTotal(x);
            allCost += x.cost;
        });
        $('petStats').innerHTML =
            xiuTile('当前号次数', fmt(petCharTotal(c), 0) + ' 次', petCharName(pet.char) + ' 记过的任务数') +
            // 成本这一格可点：明细按任务拆开放在弹窗里，卡片上只留合计
            '<div class="stat stat-link" id="petCostTile" role="button" tabindex="0" title="点开看成本详情">' +
                '<div class="stat-label">当前号成本</div>' +
                '<div class="stat-value">' + fmtAmount(c.cost) + ' 万</div>' +
                '<div class="stat-note">点开看成本详情</div>' +
            '</div>' +
            xiuTile('全部号次数', fmt(allCount, 0) + ' 次', '1~5 号累加') +
            xiuTile('全部号合计', fmtAmount(allCost) + ' 万', '成本单位万梦幻币');
        $('petTotalNote').textContent = petCharName(pet.char) + ' · 成本 ' + fmtAmount(c.cost) + ' 万（全部号 ' +
            fmtAmount(allCost) + ' 万）';
    }

    // 成本按任务拆开：撤销栈里每笔都带任务序号，按它汇总就是真实花费（没有记录时全 0）
    function petCostSplit(c) {
        var by = [];
        for (var i = 0; i < PET_TASKS.length; i++) { by.push(0); }
        (c.stack || []).forEach(function (s) {
            if (s.task >= 0 && s.task < by.length) { by[s.task] += s.cost; }
        });
        return by;
    }

    function petOpenCostDetail() {
        var c = pet.chars[pet.char];
        var split = petCostSplit(c);
        var total = 0;
        split.forEach(function (v) { total += v; });

        $('petCostDetailTitle').textContent = '成本详情 · ' + petCharName(pet.char);
        $('petCostDetailNote').textContent = petToday() + ' 这一轮逐笔登记的本号成本；单位万梦幻币。';

        var rows = '';
        PET_ORDER.forEach(function (i) {
            var n = c.counts[i] || 0;
            var cost = split[i] || 0;
            if (n <= 0 && cost <= 0) { return; }
            var pct = total > 0 ? Math.round(cost / total * 100) : 0;
            rows += '<tr><td class="name">' + PET_TASKS[i].name + '</td>' +
                '<td class="num">' + fmt(n, 0) + '</td>' +
                '<td class="num">' + fmtAmount(cost) + ' 万</td>' +
                '<td class="pct"><div class="pet-cost-pct"><i><b style="width:' + pct + '%"></b></i>' +
                '<span>' + pct + '%</span></div></td></tr>';
        });
        if (rows === '') {
            rows = '<tr><td class="pet-empty" colspan="4">本号还没有登记过任务</td></tr>';
        } else {
            rows += '<tr><td class="name">合计</td><td class="num">' + fmt(petCharTotal(c), 0) +
                '</td><td class="num">' + fmtAmount(total) + ' 万</td><td class="pct"></td></tr>';
        }

        var charTiles = '';
        var allCost = 0;
        for (var k = 0; k < PET_CHAR_COUNT; k++) {
            allCost += pet.chars[k].cost;
            charTiles += xiuTile(petCharName(k) + ' 成本', fmtAmount(pet.chars[k].cost) + ' 万',
                petCharTotal(pet.chars[k]) + ' 个任务');
        }
        charTiles += xiuTile('全部号合计', fmtAmount(allCost) + ' 万', '1~5 号累加');

        $('petCostBody').innerHTML =
            '<div class="table-wrap"><table class="grid"><thead><tr>' +
            '<th style="width:42%">任务</th><th>次数</th><th>成本</th><th>占比</th></tr></thead>' +
            '<tbody>' + rows + '</tbody></table></div>' +
            '<p class="pet-sub-title">各号概览</p>' +
            '<div class="stat-grid auto">' + charTiles + '</div>';
        $('petCostDetailDlg').hidden = false;
    }

    function petCloseCostDetail() { $('petCostDetailDlg').hidden = true; }

    function renderPet() {
        renderPetChars();
        renderPetTasks();
        renderPetStats();
        renderPetRun();
    }

    function petToday() { return isoDate(new Date()); }

    // 只重画会变的部分：切换号时仍走 renderPet（页签高亮也要换）
    function petSync() {
        renderPetTasks();
        renderPetStats();
        renderPetRun();
    }

    // ---------------- 本轮（可跨天的同一轮） ----------------

    // pet_run.txt 与经典版 PetLoadRun 同格式：run/start/days + fday/f0..f4 + c/d/t 各 5 行。
    // d 行是“任务序号:成本”的录入顺序串，正好就是撤销栈。
    function petRunLast() {
        var days = String(pet.runDays || '');
        var p = days.lastIndexOf(',');
        return p < 0 ? days : days.slice(p + 1);
    }

    // 今天距开始日第几天（按日历日算，中间断几天也算天数）；日期不合法时按第 1 天
    function petRunDayNo() {
        if (String(pet.runStart || '').length !== 10) { return 1; }
        var n = petDayDiff(pet.runStart, petToday()) + 1;
        return n > 1 ? n : 1;
    }

    // 距最近一次记数过了几天：太久没动时状态条会提一句，避免以为早就结束了还接着记
    function petRunIdle() {
        var last = petRunLast();
        if (last.length !== 10) { return 0; }
        var n = petDayDiff(last, petToday());
        return n > 0 ? n : 0;
    }

    // 有改动才推进这一轮：第一次记数开新一轮，换了日历日就把今天追加进 days
    function petRunTouch() {
        var today = petToday();
        if (pet.runId === '') {
            pet.runId = 'R' + today.replace(/-/g, '');
            pet.runStart = today;
            pet.runDays = today;
            return;
        }
        if (petRunLast() !== today) { pet.runDays = pet.runDays ? pet.runDays + ',' + today : today; }
    }

    function petRunTotals() {
        var count = 0;
        var cost = 0;
        pet.chars.forEach(function (c) {
            count += petCharTotal(c);
            cost += c.cost;
        });
        return { count: count, cost: cost };
    }

    // 还有没有没结束、且计算区有数据的号
    function petRunHasLive() {
        for (var i = 0; i < PET_CHAR_COUNT; i++) {
            if (!petFrozenOn(i) && petCharHasData(pet.chars[i])) { return true; }
        }
        return false;
    }

    // “今天已结束”标记只在当天有效：fday 不是今天，昨天那批标记就作废
    function petFrozenOn(i) { return pet.frozenDay === petToday() && !!pet.frozen[i]; }

    function petFrozenAny() {
        if (pet.frozenDay !== petToday()) { return false; }
        for (var i = 0; i < PET_CHAR_COUNT; i++) { if (pet.frozen[i]) { return true; } }
        return false;
    }

    function petFrozenNames() {
        if (pet.frozenDay !== petToday()) { return ''; }
        var names = [];
        for (var i = 0; i < PET_CHAR_COUNT; i++) { if (pet.frozen[i]) { names.push(petCharName(i)); } }
        return names.join('、');
    }

    // 标记某号今天已结束；换了一天先把上一轮的标记整体作废
    function petSetFrozen(i, on) {
        if (pet.frozenDay !== petToday()) {
            pet.frozenDay = petToday();
            for (var k = 0; k < PET_CHAR_COUNT; k++) { pet.frozen[k] = false; }
        }
        pet.frozen[i] = !!on;
    }

    // 取消某号的标记（该号又记数、被清零或被回填）
    function petClearFrozen(i) {
        pet.frozen[i] = false;
        if (!petFrozenAny()) { petClearAllFrozen(); }
    }

    function petClearAllFrozen() {
        pet.frozenDay = '';
        for (var i = 0; i < PET_CHAR_COUNT; i++) { pet.frozen[i] = false; }
    }

    // 状态条：没开始 / 第几天 + 合计；跨天加色，太久没记数提醒一句
    function renderPetRun() {
        var el = $('petRunBar');
        if (!el) { return; }
        el.className = 'pet-run';
        if (pet.runId === '') {
            if (petFrozenAny()) {
                el.textContent = '本轮：今天 ' + petFrozenNames() +
                    ' 已结束（今天的记录已写入；再点 + 开始新一轮）';
            } else {
                el.textContent = '本轮：未开始（点 + 自动开始；今天没跑完，隔一两天打开会接着算）';
            }
            return;
        }
        var tot = petRunTotals();
        var day = petRunDayNo();
        var idle = petRunIdle();
        var text = '本轮 ' + petShortDate(pet.runStart) + ' 开始 · 第 ' + day + ' 天 · 合计 ' +
            tot.count + ' 次 / ' + fmtAmount(tot.cost) + ' 万梦幻币';
        if (petFrozenAny()) { text += ' · 已结束：' + petFrozenNames(); }
        if (day > 1) {
            el.className = 'pet-run is-cont';
            text = '跨天续跑 · ' + text;
        }
        if (idle > 7) {
            el.className = 'pet-run is-idle';
            text += '（上次记数是 ' + petShortDate(petRunLast()) + '，已 ' + idle +
                ' 天；不是这一轮就点「结束本轮」）';
        }
        el.textContent = text;
    }

    // 写本轮文件：run 为空但今天还有已结束的号时也要写（否则下次打开丢掉标记，
    // 第一次快照就会把那些号今天的记录删掉）。
    function petSave() {
        if (!bridge.live) { return; }
        if (pet.runId === '' && !petFrozenAny()) {
            writeFile(PET_RUN, '').catch(function () { });
            return;
        }
        var lines = ['run=' + pet.runId, 'start=' + pet.runStart, 'days=' + pet.runDays];
        if (pet.frozenDay !== '') {
            lines.push('fday=' + pet.frozenDay);
            for (var f = 0; f < PET_CHAR_COUNT; f++) {
                if (pet.frozen[f]) { lines.push('f' + f + '=1'); }
            }
        }
        if (pet.runId !== '') {
            pet.chars.forEach(function (c, i) {
                lines.push('c' + i + '=' + c.counts.join(','));
                lines.push('d' + i + '=' + c.stack.map(function (s) {
                    return s.task + ':' + petFmtPlain(s.cost);
                }).join(','));
                lines.push('t' + i + '=' + petFmtPlain(c.cost));
            });
        }
        writeFile(PET_RUN, lines.join('\r\n') + '\r\n').catch(function () {
            toast('本轮进度没能保存，关窗后可能接不上这一轮', true);
        });
    }

    // 启动时读回：关键字段缺失就当没这一轮（不拿半截数据接着记）
    function petApplyRun(text) {
        var map = petMap(text);
        petInitData();
        var loaded = !!(map.run && String(map.start || '').length === 10);
        if (loaded) {
            pet.runId = String(map.run);
            pet.runStart = String(map.start);
            pet.runDays = String(map.days || '');
            for (var i = 0; i < PET_CHAR_COUNT; i++) {
                var c = petBlank();
                if (map['c' + i]) {
                    map['c' + i].split(',').forEach(function (v, j) {
                        var n = Number(v);
                        if (j < PET_TASKS.length && isFinite(n) && n > 0) { c.counts[j] = Math.floor(n); }
                    });
                }
                if (map['d' + i]) { c.stack = petStackFrom(map['d' + i]); }
                var t = Number(map['t' + i]);
                if (isFinite(t) && t > 0) { c.cost = t; }
                pet.chars[i] = c;
            }
        }
        if (map.fday) {
            pet.frozenDay = String(map.fday);
            for (var k = 0; k < PET_CHAR_COUNT; k++) { pet.frozen[k] = map['f' + k] === '1'; }
        }
        return loaded;
    }

    // 旧版新界面只写 pet_counts.txt（v=1）：当成今天开的一轮接过来，之后写 v=2 作废
    function petApplyLegacy(text) {
        var map = petMap(text);
        if (map.v !== '1') { return false; }
        var today = petToday();
        petInitData();
        pet.runId = 'R' + today.replace(/-/g, '');
        pet.runStart = today;
        pet.runDays = today;
        for (var i = 0; i < PET_CHAR_COUNT; i++) {
            var c = petBlank();
            if (map['c' + i]) {
                map['c' + i].split(',').forEach(function (v, j) {
                    var n = Number(v);
                    if (j < PET_TASKS.length && isFinite(n) && n > 0) { c.counts[j] = Math.floor(n); }
                });
            }
            c.stack = petStackFrom(map['k' + i]);
            var t = Number(map['t' + i]);
            if (isFinite(t) && t > 0) { c.cost = t; }
            pet.chars[i] = c;
        }
        petSave();
        writeFile(PET_LEGACY, 'v=2\r\n').catch(function () { });
        return true;
    }

    function petLoad() {
        if (!bridge.live) {
            petInitData();
            renderPet();
            petRenderCal();
            return Promise.resolve();
        }
        pet.histReady = false;
        return bridge.call('fs.exists', { path: PET_RUN }).then(function (hasRun) {
            if (!hasRun) {
                // 第一次用新界面：把旧版的计数接成“今天开的一轮”
                return bridge.call('fs.read', { path: PET_LEGACY }).then(function (old) {
                    if (old && petApplyLegacy(old)) { return; }
                    petInitData();
                });
            }
            return bridge.call('fs.read', { path: PET_RUN }).then(function (text) {
                petApplyRun(text || '');
            });
        }).then(function () {
            // pet_counts.txt 里的旧计数只要被接管过就作废：结束本轮后 pet_run.txt 会清空，
            // 下次启动不能把旧数字再搬回来
            return bridge.call('fs.read', { path: PET_LEGACY }).then(function (old) {
                if (old && petMap(old).v === '1') { writeFile(PET_LEGACY, 'v=2\r\n').catch(function () { }); }
            }).catch(function () { });
        }).then(function () {
            if (pet.frozenDay !== petToday()) { petClearAllFrozen(); }
            renderPet();
            return petHistLoad(true);
        }).catch(function () {
            petInitData();
            renderPet();
            petRenderCal();
        });
    }

    // ---------------- 历史记录（日历 / 回填 / 导入导出） ----------------

    // 内存结构与文件一致：{ text, days: {date: [记录]}, order: [date] }，记录就是 petParseLine 的结果
    function petCloneHist() {
        var h = petHistBlank();
        h.text = pet.hist.text;
        pet.hist.order.forEach(function (d) {
            if (pet.hist.days[d]) { h.days[d] = pet.hist.days[d].slice(); h.order.push(d); }
        });
        return h;
    }

    // 日期升序、丢掉空日期，再按行重排全文（写盘只认 text）
    function petHistNormalize(h) {
        var order = [];
        h.order.forEach(function (d) {
            if (h.days[d] && h.days[d].length) { order.push(d); }
        });
        h.order = order;
        h.order.sort();
        h.text = petHistText(h);
        return h;
    }

    function petHistCount(h) {
        var n = 0;
        h.order.forEach(function (d) { n += h.days[d].length; });
        return n;
    }

    // 写盘失败只在“由成功变失败”时提示一次，连点 + 不会刷屏
    function petHistFail(msg) {
        if (pet.histWarn) { return; }
        pet.histWarn = true;
        toast(msg, true);
    }

    function petHistLoad(silent) {
        pet.histReady = true;
        if (!bridge.live) { pet.histBad = false; petRenderCal(); return Promise.resolve(); }
        return bridge.call('fs.read', { path: PET_HIST }).then(function (text) {
            try {
                pet.hist = petParseHist(text || '');
                pet.histBad = false;
            } catch (e) {
                pet.hist = petHistBlank();
                pet.histBad = true;
                if (!silent) { petHistFail('历史记录有读不懂的行，日历先跳过：' + e); }
            }
            petRenderCal();
        }).catch(function () {
            pet.hist = petHistBlank();
            pet.histBad = true;
            petRenderCal();
            if (!silent) { toast('读取历史记录失败', true); }
        });
    }

    // 计算区里这一号现在的样子 → 一行历史（明细顺序即撤销栈顺序）
    function petHistRecord(c, idx, date) {
        var parts = c.stack.map(function (s) { return s.task + ':' + petFmtPlain(s.cost); });
        return {
            date: date, char: idx, counts: c.counts.slice(),
            details: c.stack.map(function (s) { return [s.task, s.cost]; }),
            total: c.cost,
            line: date + '|' + idx + '|' + c.counts.join(',') + '|' + parts.join(',') + '|' + petFmtPlain(c.cost)
        };
    }

    // 把计算区现在的样子写成“今天”的快照，按号合并：
    //   有数据的号 → 用现在的数字覆盖；
    //   今天已结束、计算区已清零的号 → 保留文件里今天那一行（否则结束一个号再记别的号会被抹掉）；
    //   其余号 → 今天不留行（清零等于放弃这一号今天的记录）。
    // 内存与日历同步更新（点一下就看得见），写盘异步；写失败返回 ok:false，调用方据此决定要不要清零。
    function petTodaySnapshot() {
        var today = petToday();
        var old = pet.hist.days[today] || [];
        var day = [];
        for (var i = 0; i < PET_CHAR_COUNT; i++) {
            if (petCharHasData(pet.chars[i])) {
                day.push(petHistRecord(pet.chars[i], i, today));
            } else if (petFrozenOn(i)) {
                for (var k = 0; k < old.length; k++) {
                    if (old[k].char === i) { day.push(old[k]); break; }
                }
            }
        }
        if (!day.length && !pet.hist.days[today]) { return Promise.resolve({ ok: true, error: '' }); }
        var h = petCloneHist();
        delete h.days[today];
        h.order = h.order.filter(function (d) { return d !== today; });
        if (day.length) {
            day.sort(function (a, b) { return a.char - b.char; });
            h.days[today] = day;
            h.order.push(today);
        }
        petHistNormalize(h);
        if (h.text === pet.hist.text) { petRenderCal(); return Promise.resolve({ ok: true, error: '' }); }
        pet.hist = h;
        petRenderCal();
        if (!bridge.live) { return Promise.resolve({ ok: true, error: '' }); }
        return writeFile(PET_HIST, h.text).then(function () {
            pet.histWarn = false;
            return { ok: true, error: '' };
        }, function () {
            petHistFail('历史记录没能写入（可能被其它程序占用），下次 + / - 会再试一次');
            return { ok: false, error: '文件可能被其他程序占用' };
        });
    }

    // 用内存里的历史整体重写文件（导入 / 删除走这里）
    function petHistCommit(h) {
        petHistNormalize(h);
        pet.hist = h;
        pet.histBad = false;
        petRenderCal();
        if (!bridge.live) { return; }
        writeFile(PET_HIST, h.text).then(function () {
            pet.histWarn = false;
        }, function () {
            petHistFail('历史记录没能写入（可能被其它程序占用），稍后再试一次');
        });
    }

    // 日历：周日起头，有记录的日期紫底可点，今天描边
    function petRenderCal() {
        var box = $('petCal');
        if (!box) { return; }
        if (!pet.calYear) {
            var now = new Date();
            pet.calYear = now.getFullYear();
            pet.calMonth = now.getMonth() + 1;
        }
        $('petCalTitle').textContent = pet.calYear + '年' + pet.calMonth + '月';
        if (pet.histBad) {
            $('petCalNote').textContent = '历史文件有读不懂的行，日历只显示能认出来的记录';
        } else if (!pet.hist.order.length) {
            $('petCalNote').textContent = '还没有保存过记录；点 + 记一次就会写进今天';
        } else {
            $('petCalNote').textContent = '共 ' + petHistCount(pet.hist) + ' 行 · ' + pet.hist.order.length +
                ' 天；高亮日期点开查看';
        }
        var first = new Date(pet.calYear, pet.calMonth - 1, 1);
        var days = new Date(pet.calYear, pet.calMonth, 0).getDate();
        var today = petToday();
        var html = '';
        '日一二三四五六'.split('').forEach(function (w) {
            html += '<div class="pet-cal-dow">' + w + '</div>';
        });
        for (var b = 0; b < first.getDay(); b++) { html += '<div class="pet-day blank"></div>'; }
        for (var d = 1; d <= days; d++) {
            var iso = pet.calYear + '-' + p2(pet.calMonth) + '-' + p2(d);
            var has = !!(pet.hist.days[iso] && pet.hist.days[iso].length);
            var cls = 'pet-day' + (has ? ' has' : '') + (iso === today ? ' today' : '');
            if (has) {
                html += '<button class="' + cls + '" data-date="' + iso + '">' + d + '</button>';
            } else {
                html += '<div class="' + cls + '">' + d + '</div>';
            }
        }
        var tail = (first.getDay() + days) % 7;
        if (tail) { for (var t = tail; t < 7; t++) { html += '<div class="pet-day blank"></div>'; } }
        box.innerHTML = html;
    }

    function petShiftMonth(delta) {
        petRenderCal();
        var m = pet.calMonth + delta;
        var y = pet.calYear;
        if (m < 1) { m = 12; y -= 1; }
        if (m > 12) { m = 1; y += 1; }
        pet.calYear = y;
        pet.calMonth = m;
        petRenderCal();
    }

    // 某一天的弹窗：标题带合计，正文是“任务 × 号”矩阵 + 逐笔明细（最新在上）
    function petOpenDay(date) {
        var records = pet.hist.days[date] || [];
        if (!records.length) { return; }
        pet.selDate = date;
        var chars = {};
        var count = 0;
        var cost = 0;
        records.forEach(function (r) {
            var n = 0;
            r.counts.forEach(function (v) { n += v; });
            if (n > 0 || Number(r.total) > 0) { chars[r.char] = true; }
            count += n;
            cost += Number(r.total);
        });
        $('petHistTitle').textContent = date.slice(0, 4) + '年' + petDateCn(date) + ' · ' +
            Object.keys(chars).length + ' 个号 · ' + count + ' 次 · ' + fmtAmount(cost) + ' 万梦幻币';
        $('petHistBody').innerHTML = petHistHtml(records);
        $('petHistDlg').hidden = false;
    }

    function petCloseHist() {
        $('petHistDlg').hidden = true;
        pet.selDate = '';
    }

    function petHistHtml(records) {
        var c, t;
        var cnt = [];
        var sum = [];
        var used = [];
        for (c = 0; c < PET_CHAR_COUNT; c++) {
            cnt.push([]);
            sum.push([]);
            used.push(false);
            for (t = 0; t < PET_TASKS.length; t++) { cnt[c].push(0); sum[c].push(0); }
        }
        records.forEach(function (r) {
            if (r.char < 0 || r.char >= PET_CHAR_COUNT) { return; }
            for (t = 0; t < PET_TASKS.length; t++) { cnt[r.char][t] += Number(r.counts[t] || 0); }
            r.details.forEach(function (d) {
                if (d[0] >= 0 && d[0] < PET_TASKS.length) { sum[r.char][d[0]] += Number(d[1]); }
            });
        });
        var colCnt = [];
        var colCost = [];
        for (c = 0; c < PET_CHAR_COUNT; c++) {
            colCnt.push(0);
            colCost.push(0);
            for (t = 0; t < PET_TASKS.length; t++) {
                if (cnt[c][t] > 0 || sum[c][t] > 0) { used[c] = true; }
                colCnt[c] += cnt[c][t];
                colCost[c] += sum[c][t];
            }
        }
        var html = '<p class="hint">想把这一天当作起点接着算？点号名下面的「回填此号」只补那一号；底部「回填全部号」是 5 个号一起。历史记录本身不变，也不会写成今天的记录。</p>';
        html += '<div class="pet-sub-title">【成本汇总】</div>';
        var cols = 0;
        for (c = 0; c < PET_CHAR_COUNT; c++) { if (used[c]) { cols++; } }
        if (!cols) {
            html += '<p class="hint">暂无成本记录</p>';
        } else {
            html += '<table class="grid"><thead><tr><th>任务内容</th>';
            for (c = 0; c < PET_CHAR_COUNT; c++) {
                if (!used[c]) { continue; }
                html += '<th>' + petCharName(c) +
                    '<br><button class="pet-mini" data-backfill="' + c + '">回填此号</button></th>';
            }
            html += '<th>合计</th></tr></thead><tbody>';
            var grandCnt = 0;
            var grandCost = 0;
            for (t = 0; t < PET_TASKS.length; t++) {
                var row = '';
                var rowCnt = 0;
                var rowCost = 0;
                for (c = 0; c < PET_CHAR_COUNT; c++) {
                    if (!used[c]) { continue; }
                    if (cnt[c][t] > 0 || sum[c][t] > 0) {
                        rowCnt += cnt[c][t];
                        rowCost += sum[c][t];
                        row += '<td class="num">' + cnt[c][t] + ' 次 · ' + fmtAmount(sum[c][t]) + ' 万</td>';
                    } else {
                        row += '<td class="num">—</td>';
                    }
                }
                if (!rowCnt && !rowCost) { continue; }
                grandCnt += rowCnt;
                grandCost += rowCost;
                html += '<tr><td class="lv">' + PET_TASKS[t].name + '</td>' + row +
                    '<td class="num">' + rowCnt + ' 次 · ' + fmtAmount(rowCost) + ' 万</td></tr>';
            }
            html += '<tr><td class="pet-grand">全部号合计</td>';
            for (c = 0; c < PET_CHAR_COUNT; c++) {
                if (!used[c]) { continue; }
                html += '<td class="pet-grand">' + colCnt[c] + ' 次 · ' + fmtAmount(colCost[c]) + ' 万</td>';
            }
            html += '<td class="pet-grand">' + grandCnt + ' 次 · ' + fmtAmount(grandCost) + ' 万</td></tr>';
            html += '</tbody></table>';
        }
        html += '<div class="pet-sub-title">【成本明细（最新在上）】</div>';
        var any = false;
        var rows = '';
        records.forEach(function (r) {
            if (!r.details.length) { return; }
            any = true;
            rows += '<tr><td class="pet-char-cell" colspan="3">' + petCharName(r.char) + '</td></tr>';
            for (var m = r.details.length - 1; m >= 0; m--) {
                var it = r.details[m];
                rows += '<tr><td class="num">' + (m + 1) + '</td><td class="lv">' +
                    PET_TASKS[it[0]].name + '</td><td class="num">' + fmtAmount(it[1]) + '</td></tr>';
            }
        });
        if (!any) { rows = '<tr><td class="pet-empty" colspan="3">暂无成本记录</td></tr>'; }
        html += '<table class="grid"><thead><tr><th style="width:12%">序号</th><th>任务内容</th>' +
            '<th style="width:30%">成本（万）</th></tr></thead><tbody>' + rows + '</tbody></table>';
        return html;
    }

    // 回填：把历史里选中的这一天搬回计算区当起点；只落本轮文件，不写历史（写就把旧数据记成今天了）
    function petBackfill(charIdx) {
        var date = pet.selDate;
        var records = pet.hist.days[date] || [];
        if (!records.length) { return; }
        if (charIdx >= 0) {
            var found = records.some(function (r) { return r.char === charIdx; });
            if (!found) { toast(date + ' 没有 ' + petCharName(charIdx) + ' 的记录，没法单独回填这一号'); return; }
        }
        var target = charIdx >= 0 ? petCharName(charIdx) : '5 个号';
        var ask;
        if (pet.runId !== '') {
            if (charIdx >= 0) {
                ask = '当前有一轮进行中（' + petShortDate(pet.runStart) + ' 开始 · 第 ' + petRunDayNo() +
                    ' 天），回填会把 ' + target + ' 现在的进度换成 ' + date + ' 的，其他号接着算。';
            } else {
                var tot = petRunTotals();
                ask = '当前有一轮进行中（' + petShortDate(pet.runStart) + ' 开始 · 第 ' + petRunDayNo() +
                    ' 天 · 合计 ' + tot.count + ' 次 / ' + fmtAmount(tot.cost) + ' 万梦幻币），回填会把它整个替换掉。';
            }
        } else {
            ask = '当前没有进行中的一轮，回填后以 ' + date + ' 为起点接着算。';
        }
        var scope = charIdx >= 0
            ? '只把 ' + target + ' 的次数、累计成本与逐笔明细还原到计算区，其他号不动。'
            : '5 个号各自的次数、累计成本与逐笔明细一起还原。';
        if (!window.confirm('把 ' + date + ' 的历史记录回填到成本计算区：' + scope + '\n\n' + ask +
            '\n已保存的历史记录不会改动，也不会被写成今天的记录。\n\n是否继续？')) { return; }
        var from = charIdx >= 0 ? charIdx : 0;
        var to = charIdx >= 0 ? charIdx : PET_CHAR_COUNT - 1;
        var i;
        if (charIdx < 0) {
            for (i = 0; i < PET_CHAR_COUNT; i++) { pet.chars[i] = petBlank(); }
        }
        records.forEach(function (r) {
            if (r.char < from || r.char > to) { return; }
            var c = petBlank();
            for (var t = 0; t < PET_TASKS.length; t++) {
                if (r.counts[t] > 0) { c.counts[t] = r.counts[t]; }
            }
            c.stack = r.details.map(function (d) { return { task: d[0], cost: d[1] }; });
            c.cost = Number(r.total) || 0;
            pet.chars[r.char] = c;
        });
        if (charIdx >= 0) { petClearFrozen(charIdx); } else { petClearAllFrozen(); }
        if (pet.runId === '') {
            pet.runId = 'R' + date.replace(/-/g, '');
            pet.runStart = date;
            pet.runDays = date;
        } else if (pet.runStart === '' || date < pet.runStart) {
            pet.runStart = date;
        }
        petRunTouch();
        petSave();
        petCloseHist();
        petSync();
        setStatus('已把 ' + date + ' 的 ' + target + ' 记录回填到计算区');
        toast('回填完成：可以点 + / - 接着记，跑完点「结束本轮」会写进今天的记录');
    }

    // 删除只动历史文件，不改计算区；两步确认，不可撤销
    function petDeleteDay() {
        var date = pet.selDate;
        if (!date || !(pet.hist.days[date] || []).length) { return; }
        if (!window.confirm('即将永久删除 ' + date + ' 的全部号历史记录。\n\n此操作不可撤销，建议先「导出」备份。' +
            '当前的计数与成本不受影响。\n\n是否继续？')) { return; }
        if (!window.confirm('再次确认：删除 ' + date + ' 的历史记录，其他日期保留。\n\n确定删除吗？')) { return; }
        var h = petCloneHist();
        delete h.days[date];
        h.order = h.order.filter(function (d) { return d !== date; });
        petHistCommit(h);
        petCloseHist();
        setStatus('已删除 ' + date + ' 的历史记录');
    }

    function petExport() {
        var text = petHistText(pet.hist);
        if (text === '') { toast('还没有已保存的历史记录（先记一次，或从经典版 / 移动版导入）'); return; }
        $('petIoTitle').textContent = '导出历史记录（与经典版、移动版通用）';
        $('petIoNote').textContent = '共 ' + petHistCount(pet.hist) + ' 行。点「复制全部」复制文本，再到经典版或移动版的「导入」粘贴。';
        $('petIoText').value = text;
        $('btnPetIoOk').hidden = true;
        $('btnPetIoCopy').hidden = false;
        $('petIoDlg').hidden = false;
        $('petIoText').focus();
        $('petIoText').select();
    }

    function petImport() {
        $('petIoTitle').textContent = '导入历史记录（与经典版、移动版通用）';
        $('petIoNote').textContent = '粘贴导出的记录文本后点「导入」。导入日期整日覆盖本机同一天的记录，其他日期保留；不影响计算区现在的数字。';
        $('petIoText').value = '';
        $('btnPetIoOk').hidden = false;
        $('btnPetIoCopy').hidden = true;
        $('petIoDlg').hidden = false;
        $('petIoText').focus();
    }

    function petCloseIo() {
        $('petIoDlg').hidden = true;
    }

    // 复制导出文本：壳里走剪贴板命令，预览模式退化为选中待手动 Ctrl+C
    function petIoCopy() {
        var text = $('petIoText').value;
        if (bridge.live) {
            bridge.call('clip.text', { text: text }).then(function () {
                toast('已复制到剪贴板');
            }, function () {
                $('petIoText').select();
                toast('复制被拦截，文本已全选，请按 Ctrl+C', true);
            });
            return;
        }
        $('petIoText').focus();
        $('petIoText').select();
        try { document.execCommand('copy'); toast('已复制到剪贴板'); }
        catch (e) { toast('文本已全选，请按 Ctrl+C', true); }
    }

    function petIoOk() {
        var incoming;
        try { incoming = petParseHist($('petIoText').value); }
        catch (e) { toast('导入失败：' + e, true); return; }
        if (!incoming.order.length) { toast('请先粘贴历史记录文本', true); $('petIoText').focus(); return; }
        if (pet.histBad && !window.confirm('本机历史文件里有读不懂的行，导入会整份重写文件，坏行一起清掉。继续导入？')) { return; }
        var lines = petHistCount(incoming);
        var days = incoming.order.length;
        var h = petCloneHist();
        incoming.order.forEach(function (d) {
            h.days[d] = incoming.days[d];
            if (h.order.indexOf(d) < 0) { h.order.push(d); }
        });
        petHistCommit(h);
        petCloseIo();
        setStatus('已导入 ' + lines + ' 行（' + days + ' 天）历史记录');
    }

    // 结束当前号：先把这一号写成今天的历史，成功后才清零并打“今天已结束”标记
    function petEndChar() {
        var i = pet.char;
        var c = pet.chars[i];
        if (!petCharHasData(c)) {
            toast(petFrozenOn(i)
                ? petCharName(i) + ' 今天已经结束过了，记录就在今天的历史里；要重新跑直接点 +'
                : petCharName(i) + ' 今天还没有可结束的记录（先点 + 记一次）');
            return;
        }
        if (!window.confirm('结束 ' + petCharName(i) + '：' + petCharTotal(c) + ' 次 / ' + fmtAmount(c.cost) +
            ' 万梦幻币。\n\n确认后把这一号现在的数字写进「' + petToday() + '」的历史记录并清零，其他号照常接着记。' +
            '\n\n要现在结束吗？')) { return; }
        petTodaySnapshot().then(function (snap) {
            if (!snap.ok) { toast('写入历史记录失败，' + petCharName(i) + ' 尚未结束：' + snap.error, true); return; }
            petSetFrozen(i, true);
            pet.chars[i] = petBlank();
            if (!petRunHasLive()) { pet.runId = ''; pet.runStart = ''; pet.runDays = ''; }
            petSave();
            petSync();
            setStatus(petCharName(i) + ' 已结束，今天的记录已写入历史');
        });
    }

    // 结束本轮：先快照，再把所有“还在记”的号清零；已单独结束的号不动（今天那行原样保留）
    function petEndRun() {
        if (pet.runId === '') {
            toast(petFrozenAny()
                ? '今天 ' + petFrozenNames() + ' 已经结束并写入记录了；要再跑一轮直接点 +'
                : '现在没有进行中的一轮（点 + 会自动开始）');
            return;
        }
        var tot = petRunTotals();
        if (tot.count === 0 && tot.cost === 0) { toast('没有还在记的号可以结束'); return; }
        var range = petShortDate(pet.runStart);
        if (petRunLast() !== pet.runStart) { range += ' ~ ' + petShortDate(petRunLast()); }
        var ask = '结束本轮：' + range + '，已跨 ' + petRunDayNo() + ' 天，还在记的号合计 ' + tot.count + ' 次 / ' +
            fmtAmount(tot.cost) + ' 万梦幻币。\n\n确认后先把这一轮写成「' + petToday() +
            '」的历史记录，再把还在记的号的计数与成本清零，下次点 + 开始新的一轮。';
        if (petFrozenAny()) { ask += '\n今天已经单独结束的 ' + petFrozenNames() + ' 保持原样，不会重复记录。'; }
        if (!window.confirm(ask + '\n\n要现在结束吗？')) { return; }
        petTodaySnapshot().then(function (snap) {
            if (!snap.ok) { toast('写入历史记录失败，本轮尚未结束：' + snap.error, true); return; }
            var any = false;
            for (var i = 0; i < PET_CHAR_COUNT; i++) {
                if (!petFrozenOn(i) && petCharHasData(pet.chars[i])) {
                    petSetFrozen(i, true);
                    pet.chars[i] = petBlank();
                    any = true;
                }
            }
            pet.runId = '';
            pet.runStart = '';
            pet.runDays = '';
            if (!any && !petFrozenAny()) { petClearAllFrozen(); }
            petSave();
            petSync();
            setStatus('本轮已结束，已写成 ' + petToday() + ' 的历史记录');
        });
    }

    // 记一次：次数 +1，成本入栈（成本 0 也入栈，保证撤销与次数一一对应）
    function petRecord(taskIdx, cost) {
        var c = pet.chars[pet.char];
        // 今天已单独结束的号又点 +：算同一天重新跑，今天的记录会被新数字覆盖
        petClearFrozen(pet.char);
        c.counts[taskIdx] += 1;
        c.cost += cost;
        c.stack.push({ task: taskIdx, cost: cost });
        petRunTouch();
        petSync();
        petSave();
        petTodaySnapshot();
        setStatus(petCharName(pet.char) + ' · ' + PET_TASKS[taskIdx].name + ' +1' +
            (cost > 0 ? '，成本 ' + fmtAmount(cost) + ' 万' : ''));
    }

    function petUndo(taskIdx) {
        var c = pet.chars[pet.char];
        if (c.counts[taskIdx] <= 0) { toast('这项没有可撤销的记录', true); return; }
        // 该项最近的一笔（不是全局最后一笔）
        var pos = -1;
        for (var i = c.stack.length - 1; i >= 0; i--) {
            if (c.stack[i].task === taskIdx) { pos = i; break; }
        }
        var cost = pos >= 0 ? c.stack[pos].cost : 0;
        if (cost > 0 && !window.confirm('撤销 ' + petCharName(pet.char) + '「' + PET_TASKS[taskIdx].name +
            '」最近一次记录，同时扣回 ' + fmtAmount(cost) + ' 万梦幻币？')) { return; }
        if (pos >= 0) { c.stack.splice(pos, 1); }
        c.counts[taskIdx] -= 1;
        c.cost -= cost;
        if (c.cost < 0) { c.cost = 0; }
        petRunTouch();
        petSync();
        petSave();
        petTodaySnapshot();
        setStatus(petCharName(pet.char) + ' · ' + PET_TASKS[taskIdx].name + ' 撤销一次' +
            (cost > 0 ? '，扣回 ' + fmtAmount(cost) + ' 万' : ''));
    }

    function petOpenCost(taskIdx) {
        pet.dlgTask = taskIdx;
        $('petCostTitle').textContent = '登记成本 · ' + PET_TASKS[taskIdx].name;
        $('petCostInput').value = '';
        $('petCostDlg').hidden = false;
        $('petCostInput').focus();
    }

    function petCloseCost() {
        $('petCostDlg').hidden = true;
        pet.dlgTask = -1;
    }

    function petConfirmCost() {
        var raw = $('petCostInput').value.trim();
        var cost = 0;
        if (raw !== '') {
            cost = num(raw);
            if (cost === null || cost === undefined || cost < 0) {
                toast('成本要填数字（万梦幻币），留空按 0 算', true);
                $('petCostInput').focus();
                return;
            }
            cost = Math.round(cost * 100) / 100;
        }
        var task = pet.dlgTask;
        petCloseCost();
        if (task >= 0) { petRecord(task, cost); }
    }

    // 清零当前号：已单独结束的号不走这里（它今天那行就是结束留下的记录，清零也清不出东西）
    function petReset() {
        var i = pet.char;
        if (petFrozenOn(i)) {
            toast(petCharName(i) + ' 今天已经结束过了，计算区本来就是空的；要重新跑直接点 +（今天这一条会更新）');
            return;
        }
        var c = pet.chars[i];
        if (petCharHasData(c) && !window.confirm('将清空 ' + petCharName(i) + ' 的全部次数与成本（当前 ' +
            fmtAmount(c.cost) + ' 万梦幻币），其他号与本轮进度不受影响。这一号今天已存的旧数字会在下一次保存时去掉' +
            '（别的日期不动）。是否继续？')) { return; }
        pet.chars[i] = petBlank();
        if (pet.runId !== '') {
            var tot = petRunTotals();
            // 整轮都清空了：不留一个 0 次 0 元的空轮次（今天已结束号的标记还要留着）
            if (tot.count === 0 && tot.cost === 0) { pet.runId = ''; pet.runStart = ''; pet.runDays = ''; }
        }
        petSync();
        petSave();
        petTodaySnapshot();
        setStatus('已清零 ' + petCharName(i));
    }

    function initPet() {
        petInitData();
        renderPet();

        $('petChars').addEventListener('click', function (e) {
            var btn = e.target.closest('.seg-btn');
            if (!btn) { return; }
            pet.char = Number(btn.dataset.char) || 0;
            renderPet();
            petSave();
            setStatus('已切到 ' + petCharName(pet.char));
        });

        $('petTasks').addEventListener('click', function (e) {
            var btn = e.target.closest('.pet-step');
            if (!btn) { return; }
            var task = Number(btn.closest('.pet-task').dataset.task);
            if (btn.dataset.act === 'add') {
                if (pet.useCost) { petOpenCost(task); } else { petRecord(task, 0); }
            } else {
                petUndo(task);
            }
        });

        $('petCostMode').addEventListener('change', function () {
            pet.useCost = this.value !== '0';
            setStatus(pet.useCost ? '点 + 时先填成本' : '只记次数，不记成本');
        });

        $('petUndoOn').addEventListener('change', function () {
            pet.undo = this.checked;
            renderPetTasks();
        });

        $('btnPetReset').addEventListener('click', petReset);
        $('btnPetEndChar').addEventListener('click', petEndChar);
        $('btnPetEndRun').addEventListener('click', petEndRun);
        $('petCostOk').addEventListener('click', petConfirmCost);
        $('petCostCancel').addEventListener('click', petCloseCost);
        $('petCostInput').addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { petConfirmCost(); }
            if (e.key === 'Escape') { petCloseCost(); }
        });

        // 成本合计那一格：点开 / 回车都看成本详情
        $('petStats').addEventListener('click', function (e) {
            if (e.target.closest('#petCostTile')) { petOpenCostDetail(); }
        });
        $('petStats').addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && e.target.closest('#petCostTile')) { petOpenCostDetail(); }
        });
        $('btnPetCostClose').addEventListener('click', petCloseCostDetail);

        // 历史：日历翻月 / 点日期看当天
        $('btnPetPrevM').addEventListener('click', function () { petShiftMonth(-1); });
        $('btnPetNextM').addEventListener('click', function () { petShiftMonth(1); });
        $('petCal').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-date]');
            if (btn) { petOpenDay(btn.dataset.date); }
        });
        $('petHistBody').addEventListener('click', function (e) {
            var btn = e.target.closest('[data-backfill]');
            if (btn) { petBackfill(Number(btn.dataset.backfill)); }
        });
        $('btnPetDelDay').addEventListener('click', petDeleteDay);
        $('btnPetBackfillAll').addEventListener('click', function () { petBackfill(-1); });
        $('btnPetHistClose').addEventListener('click', petCloseHist);
        $('btnPetExport').addEventListener('click', petExport);
        $('btnPetImport').addEventListener('click', petImport);
        $('btnPetReload').addEventListener('click', function () { petHistLoad(false); });
        $('btnPetIoClose').addEventListener('click', petCloseIo);
        $('btnPetIoCopy').addEventListener('click', petIoCopy);
        $('btnPetIoOk').addEventListener('click', petIoOk);
        $('petIoText').addEventListener('keydown', function (e) {
            if (e.key === 'Escape') { petCloseIo(); }
        });

        petLoad();
    }

    // ---------------- 宝石成本 ----------------

    var gem = { kind: 0, maxLevel: 15, costs: [], picked: {}, picking: false };

    function kindName() { return gem.kind === 1 ? '精魄灵石' : '宝石'; }

    // 合成费（精魄灵石专用）：fee(N) = fee(N-1) * 2 + N 万；1~N 级各留一个的累计费再逐级相加
    function mergeFee(level) {
        var fee = 0;
        for (var k = 2; k <= level; k++) { fee = fee * 2 + k; }
        return fee;
    }

    function mergeFeeSum(level) {
        var total = 0;
        for (var k = 2; k <= level; k++) { total += mergeFee(k); }
        return total;
    }

    function updateGemRule() {
        $('gemRule').textContent = gem.kind === 1
            ? '合成规则：2 个 N 级精魄灵石 = 1 个 (N+1) 级精魄灵石，合成到 N 级另收 N 万梦幻币（最高 10 级）'
            : '合成规则：2 个 N 级宝石 = 1 个 (N+1) 级宝石（最高 15 级）';
        $('gemResultNote').textContent = '按 1 级单价推算，成本单位为万梦幻币（' + kindName() + '）。';
    }

    function renderGem(price) {
        gem.maxLevel = gem.kind === 1 ? 10 : 15;
        var withFee = gem.kind === 1;
        var head = '<tr><th>等级</th><th>需要 1 级（个）</th><th>累计 1 级（个）</th>' +
            (withFee ? '<th>合成消耗（万）</th>' : '') +
            '<th>单个成本（万）</th><th>累计成本（万）</th></tr>';
        var rows = '';
        gem.costs = [];
        gem.picked = {};
        for (var lv = 1; lv <= gem.maxLevel; lv++) {
            var need = Math.pow(2, lv - 1);
            var cum = Math.pow(2, lv) - 1;
            var fee = withFee ? mergeFee(lv) : 0;
            var feeSum = withFee ? mergeFeeSum(lv) : 0;
            var cost = need * price + fee;
            var total = cum * price + feeSum;
            gem.costs[lv] = cost;
            rows += '<tr><td class="lv">' + lv + ' 级</td><td>' + need + '</td><td>' + cum + '</td>' +
                (withFee ? '<td>' + fmt(fee, 0) + '</td>' : '') +
                '<td class="cost" data-lv="' + lv + '">' + fmt(cost, 2) + '</td>' +
                '<td>' + fmt(total, 2) + '</td></tr>';
        }
        $('gemTable').tHead.innerHTML = head;
        $('gemTable').tBodies[0].innerHTML = rows;
        $('gemResultCard').hidden = false;
        $('gemSum').hidden = true;
        $('gemSum').innerHTML = '';
        setPicking(false);
        setStatus(kindName() + '：' + gem.maxLevel + ' 级，1 级单价 ' + fmt(price, 2) + ' 万');
    }

    function calcGem() {
        var price = num($('gemPrice').value);
        if (price === null || price === undefined) { toast('请输入 1 级' + kindName() + '的单价', true); $('gemPrice').focus(); return; }
        if (price <= 0) { toast('单价要大于 0', true); $('gemPrice').focus(); return; }
        renderGem(price);
    }

    function setPicking(on) {
        gem.picking = on;
        var btn = $('btnGemPick');
        btn.textContent = on ? '退出选择' : '选择';
        btn.classList.toggle('is-on', on);
        $('gemResultCard').classList.toggle('is-picking', on);
        if (!on) {
            Array.prototype.forEach.call(document.querySelectorAll('#gemTable td.cost.picked'), function (td) {
                td.classList.remove('picked');
                td.innerHTML = fmt(gem.costs[Number(td.dataset.lv)], 2);
            });
            gem.picked = {};
        }
    }

    function onGemTableClick(e) {
        var td = e.target.closest('td.cost');
        if (!td || !gem.picking || e.target.classList.contains('qty')) { return; }
        var lv = Number(td.dataset.lv);
        if (gem.picked[lv]) {
            delete gem.picked[lv];
            td.classList.remove('picked');
            td.innerHTML = fmt(gem.costs[lv], 2);
        } else {
            gem.picked[lv] = true;
            td.classList.add('picked');
            td.innerHTML = fmt(gem.costs[lv], 2) +
                ' <input class="qty" type="text" inputmode="numeric" placeholder="1" title="该等级' +
                kindName() + '个数，不填默认 1 个">';
            var inp = td.querySelector('.qty');
            if (inp) { inp.focus(); }
        }
    }

    function sumGem() {
        var levels = Object.keys(gem.picked).map(Number).sort(function (a, b) { return a - b; });
        if (levels.length === 0) { toast('先点「选择」，再点表格里的金额多选', true); return; }
        var total = 0;
        var parts = [];
        for (var i = 0; i < levels.length; i++) {
            var lv = levels[i];
            var raw = $('gemTable').querySelector('td.cost[data-lv="' + lv + '"] .qty');
            var qtyText = raw ? raw.value.trim() : '';
            var qty = 1;
            if (qtyText !== '') {
                qty = Number(qtyText);
                if (isNaN(qty) || qty < 1 || Math.floor(qty) !== qty) {
                    toast(lv + ' 级的个数要是大于等于 1 的整数', true);
                    if (raw) { raw.focus(); }
                    return;
                }
            }
            total += gem.costs[lv] * qty;
            parts.push(lv + ' 级 ×' + qty);
        }
        var el = $('gemSum');
        el.hidden = false;
        el.innerHTML = '已选 <b>' + levels.length + '</b> 项（' + parts.join('、') + '），合计（' +
            kindName() + '）：<b>' + fmt(total, 2) + '</b> 万梦幻币';
        setStatus('已合计 ' + levels.length + ' 项：' + fmt(total, 2) + ' 万');
    }

    function initGem() {
        $('btnGemCalc').addEventListener('click', calcGem);
        $('gemKind').addEventListener('change', function () {
            gem.kind = Number(this.value) === 1 ? 1 : 0;
            updateGemRule();
            setPicking(false);
            $('gemResultCard').hidden = true;
            var price = num($('gemPrice').value);
            if (price && price > 0) { renderGem(price); }
        });
        $('gemPrice').addEventListener('keydown', function (e) { if (e.key === 'Enter') { calcGem(); } });
        $('btnGemPick').addEventListener('click', function () {
            if ($('gemResultCard').hidden) { toast('先填单价并点「确认换算」', true); return; }
            if (!gem.picking && Object.keys(gem.picked).length === 0 &&
                document.querySelectorAll('#gemTable td.cost').length === 0) { return; }
            setPicking(!gem.picking);
            if (gem.picking) { setStatus('选择模式：点表格里的成本金额选中，填个数后点「计算」'); }
        });
        $('btnGemSum').addEventListener('click', sumGem);
        $('gemTable').addEventListener('click', onGemTableClick);
        updateGemRule();
    }

    // ---------------- 汇率换算 ----------------

    // 基准：gold = 元 / 1000 万梦幻币（1 千万 = 1000 万）
    var GOLD_UNIT = 1000;

    function rmbToCoin(rmb, gold) { return rmb / gold * GOLD_UNIT; }
    function coinToRmb(coin, gold) { return coin / GOLD_UNIT * gold; }

    function renderRate(gold, coin, rmb) {
        var rows = '';
        rows += '<tr><td>金价比例</td><td>' + fmt(gold, 2) + ' 元 / 1000 万梦幻币</td></tr>';
        rows += '<tr><td>基准换算</td><td>1 元 = ' + fmt(rmbToCoin(1, gold), 2) + ' 万梦幻币，' +
            '1 万梦幻币 = ' + fmt(coinToRmb(1, gold), 4) + ' 元</td></tr>';
        if (coin !== null) {
            rows += '<tr><td>梦幻币 → 人民币</td><td>' + fmt(coin, 2) + ' 万 ≈ <b>' +
                fmt(coinToRmb(coin, gold), 2) + '</b> 元</td></tr>';
        }
        if (rmb !== null) {
            rows += '<tr><td>人民币 → 梦幻币</td><td>' + fmt(rmb, 2) + ' 元 ≈ <b>' +
                fmt(rmbToCoin(rmb, gold), 2) + '</b> 万梦幻币</td></tr>';
        }
        $('rateTable').tBodies[0].innerHTML = rows;
        $('rateResultCard').hidden = false;
        setStatus('金价比例 ' + fmt(gold, 2) + ' 元 / 1000 万');
    }

    function calcRate() {
        var gold = num($('rateGold').value);
        if (gold === null || gold === undefined) { toast('请填写金价比例', true); $('rateGold').focus(); return; }
        if (gold <= 0) { toast('金价比例要大于 0', true); $('rateGold').focus(); return; }
        var coin = num($('rateCoin').value);
        var rmb = num($('rateRmb').value);
        if (coin === undefined || rmb === undefined) { toast('梦幻币 / 人民币只能填数字（也可以留空）', true); return; }
        if (coin !== null && coin < 0) { toast('梦幻币不能为负数', true); return; }
        if (rmb !== null && rmb < 0) { toast('人民币不能为负数', true); return; }
        if (coin === null) { coin = undefined; }
        renderRate(gold, coin === undefined ? null : coin, rmb === null ? null : rmb);
    }

    function initRate() {
        $('btnRateCalc').addEventListener('click', calcRate);
        ['rateGold', 'rateCoin', 'rateRmb'].forEach(function (id) {
            $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') { calcRate(); } });
        });
    }

    // ---------------- 定时提醒 ----------------

    // 照 HTA 的规则：小时 -1 就是“每小时第几分几秒”，否则每天那个时刻；
    // 到点后 10 秒的窗口里只提醒一次（同一分钟不会连响）。计时器活在页面里，关窗就不再提醒。
    var remind = { on: false, hour: -1, minute: 0, second: 0, lastKey: '', timer: 0 };

    function pad2(n) { return (n < 10 ? '0' : '') + n; }

    function fillTimeSelect(id, first, last) {
        var html = '';
        for (var i = first; i <= last; i++) {
            html += '<option value="' + i + '">' + (i === -1 ? '不设置' : pad2(i)) + '</option>';
        }
        $(id).innerHTML = html;
    }

    function remindTarget(now) {
        var t = new Date(now.getTime());
        t.setHours(remind.hour < 0 ? now.getHours() : remind.hour, remind.minute, remind.second, 0);
        return t;
    }

    function remindPaint() {
        var now = new Date();
        var next = remindTarget(now);
        var mode;
        if (remind.hour >= 0) {
            if (next.getTime() <= now.getTime()) { next = new Date(next.getTime() + 86400000); }
            mode = '每天 ' + pad2(remind.hour) + ':' + pad2(remind.minute) + ':' + pad2(remind.second);
        } else {
            if (next.getTime() <= now.getTime()) { next = new Date(next.getTime() + 3600000); }
            mode = '每小时第 ' + pad2(remind.minute) + ' 分 ' + pad2(remind.second) + ' 秒';
        }
        var diff = Math.max(0, Math.round((next.getTime() - now.getTime()) / 1000));
        $('remindStatus').innerHTML = '<b>运行中</b>（' + mode + '） 下次提醒 ' +
            pad2(next.getHours()) + ':' + pad2(next.getMinutes()) + ':' + pad2(next.getSeconds()) +
            '（还剩 ' + Math.floor(diff / 3600) + ' 时 ' + Math.floor(diff % 3600 / 60) + ' 分 ' + (diff % 60) + ' 秒）';
    }

    function remindCheck() {
        var now = new Date();
        var delta = Math.round((now.getTime() - remindTarget(now).getTime()) / 1000);
        if (delta >= 0 && delta <= 10) {
            // 每小时模式要带上钟点，否则同一个“日”里每小时都会撞同一个 key
            var key = String(now.getDate()) + (remind.hour < 0 ? '-' + now.getHours() : '');
            if (key !== remind.lastKey) {
                remind.lastKey = key;
                remindNotify();
            }
        }
        remindPaint();
    }

    // 气泡优先用壳内置的任务（task.run notify，与经典版共用同一份 C# 实现），不再拉起隐藏的
    // powershell；壳还是老版本（不认识 task.run）时才回退固定脚本 app\ocr\remind_notify.ps1。
    // 双引号会把命令行参数截断，先去掉再传
    function remindNotify() {
        var now = new Date();
        var title = '定时提醒 ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':' + pad2(now.getSeconds());
        var msg = $('remindMsg').value.replace(/"/g, '');
        if (msg === '') { msg = '时间到啦！'; }
        if (!bridge.live) {
            toast('预览模式：到点了，' + msg, false);
            return;
        }
        bridge.call('task.run', { task: 'notify', title: title, message: msg, seconds: 8 }).catch(function () {
            return bridge.call('ps.run', {
                script: 'app/ocr/remind_notify.ps1',
                args: ['-Title', title, '-Message', msg, '-Seconds', '8'],
                timeoutMs: 20000
            });
        }).catch(function () {
            toast('气泡没弹出来：工具箱外壳与 app\\ocr\\remind_notify.ps1 都不可用', true);
        });
    }

    function remindSetControls(on) {
        ['remindHour', 'remindMinute', 'remindSecond', 'btnRemindStart', 'btnRemindTest'].forEach(function (id) {
            $(id).disabled = on;
        });
        $('btnRemindStop').disabled = !on;
    }

    function remindStart() {
        remind.hour = Number($('remindHour').value);
        remind.minute = Number($('remindMinute').value);
        remind.second = Number($('remindSecond').value);
        if (!(remind.minute >= 0 && remind.minute <= 59) || !(remind.second >= 0 && remind.second <= 59)) {
            toast('分钟和秒要选 0~59', true);
            return;
        }
        remind.lastKey = '';
        remind.on = true;
        remindSetControls(true);
        clearInterval(remind.timer);
        remind.timer = setInterval(remindCheck, 1000);
        // 立刻画一次状态，别让人以为没点上（到点的那一瞬间也会在这里触发一次）
        remindCheck();
        setStatus('定时提醒已启动');
    }

    function remindStop() {
        remind.on = false;
        clearInterval(remind.timer);
        remind.timer = 0;
        remindSetControls(false);
        $('remindStatus').textContent = '已停止';
        setStatus('定时提醒已停止');
    }

    function initRemind() {
        fillTimeSelect('remindHour', -1, 23);
        fillTimeSelect('remindMinute', 0, 59);
        fillTimeSelect('remindSecond', 0, 59);
        $('remindHour').value = '-1';
        $('remindMinute').value = '0';
        $('remindSecond').value = '0';
        $('btnRemindStart').addEventListener('click', remindStart);
        $('btnRemindStop').addEventListener('click', remindStop);
        $('btnRemindTest').addEventListener('click', function () {
            remindNotify();
            setStatus('已发送测试气泡');
        });
    }

    // ---------------- 在线更新 ----------------

    // 更新跑在壳内置的任务里（task.run upd，语义与经典版 app\ocr\update_toolbox.ps1 一致）：
    // 每一步整份重写 key=value 结果文件，页面轮询到终态才结算。结果文件放 app\data，升级时
    // 不会碰这一层，本机数据不会丢。老壳不认识 task.run 时才回退 ps1。
    var UPD_STATE = 'app/data/update_state.txt';
    // 自动检查开关与经典版共用 app\data\update_auto.txt：内容 1 = 打开
    var UPD_AUTO = 'app/data/update_auto.txt';
    var UPD_SHARE = 'https://pan.baidu.com/s/1PPAo-s-AXvYV6QssWiAy7Q?pwd=ttcj';

    var upd = { root: '', version: '', busy: false, gen: 0, timer: 0, link: '', auto: false, autoRan: false };

    // 开关存在文件里，和经典版一致；打不开文件就当没开，不打扰
    function updAutoLoad() {
        if (!bridge.live) { return Promise.resolve(); }
        return bridge.call('fs.read', { path: UPD_AUTO }).then(function (text) {
            upd.auto = String(text || '').trim() === '1';
            $('updAuto').checked = upd.auto;
            updAutoMaybe();
        }).catch(function () { });
    }

    function updAutoSave() {
        upd.auto = $('updAuto').checked;
        setStatus(upd.auto ? '已开启：每次打开工具箱会自动比对一次版本' : '已关闭自动检查更新');
        if (!bridge.live) { return; }
        writeFile(UPD_AUTO, upd.auto ? '1' : '0').catch(function () { });
    }

    // 要等 root 与版本号到手才能跑脚本；每次启动只自动查一次，用户自己点的不算
    function updAutoMaybe() {
        if (!upd.auto || upd.autoRan || upd.busy || !upd.root) { return; }
        upd.autoRan = true;
        setTimeout(function () {
            if (!upd.busy && upd.root) { updRun('check'); }
        }, 1200);
    }

    function updStatePath() {
        return upd.root ? upd.root + '\\app\\data\\update_state.txt' : UPD_STATE;
    }

    function updParse(text) {
        var map = {};
        String(text || '').split(/\r?\n/).forEach(function (line) {
            var p = line.indexOf('=');
            if (p > 0) { map[line.slice(0, p)] = line.slice(p + 1); }
        });
        return map;
    }

    function updShort(text) {
        var s = String(text || '').replace(/\s+/g, ' ').trim();
        if (s.length > 300) { s = s.slice(0, 300) + '…'; }
        return s;
    }

    function updEscape(text) {
        return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // 行内只认 **加粗** 与 `代码` 两种写法（与经典版一致），其余按纯文本显示
    function updMdInline(text) {
        var parts = updEscape(text).split('**');
        var out = '';
        for (var i = 0; i < parts.length; i++) {
            out += (i % 2 ? '<b>' : (i ? '</b>' : '')) + parts[i];
        }
        parts = out.split('`');
        out = '';
        for (var j = 0; j < parts.length; j++) {
            out += (j % 2 ? '<code>' : (j ? '</code>' : '')) + parts[j];
        }
        return out;
    }

    // notes 是脚本从远端 CHANGELOG 截出来的 Markdown：换行被转义成字面 \n 塞进一行
    function updNotesHtml(notes) {
        var lines = String(notes || '').split('\\n');
        var html = '';
        var list = false;
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (line === '') {
                if (list) { html += '</ul>'; list = false; }
                continue;
            }
            if (line.indexOf('## ') === 0) {
                if (list) { html += '</ul>'; list = false; }
                html += '<h4>' + updMdInline(line.slice(3)) + '</h4>';
            } else if (line.indexOf('- ') === 0) {
                if (!list) { html += '<ul>'; list = true; }
                html += '<li>' + updMdInline(line.slice(2)) + '</li>';
            } else {
                if (list) { html += '</ul>'; list = false; }
                if (line.indexOf('### ') === 0) {
                    html += '<h4 class="sub">' + updMdInline(line.slice(4)) + '</h4>';
                } else {
                    html += '<p>' + updMdInline(line) + '</p>';
                }
            }
        }
        if (list) { html += '</ul>'; }
        return html;
    }

    function updSay(text, tone) {
        var el = $('updStatus');
        el.textContent = text;
        el.className = 'upd-line' + (tone ? ' ' + tone : '');
    }

    function updShowLink(url) {
        upd.link = url || UPD_SHARE;
        $('btnUpdLink').hidden = false;
    }

    // 每次开跑先清掉上一次的结论，免得旧的“有新版本”留在页面上
    function updReset() {
        $('btnUpdApply').hidden = true;
        $('btnUpdLink').hidden = true;
        $('updNotes').hidden = true;
        $('updNotes').innerHTML = '';
        upd.link = '';
    }

    function updBusyUi(on) {
        $('btnUpdCheck').disabled = on;
        $('btnUpdApply').disabled = on;
    }

    function updStopPoll() {
        if (upd.timer) { clearInterval(upd.timer); upd.timer = 0; }
    }

    function updSettle(d) {
        if (!upd.busy) { return; }
        upd.busy = false;
        updStopPoll();
        updBusyUi(false);

        var st = d.status || '';
        var local = d.local || upd.version;
        var remote = d.remote || '';
        var notes = d.notes ? updNotesHtml(d.notes) : '';
        if (local) {
            upd.version = local;
            $('verChip').textContent = 'v' + local;
        }

        if (st === 'available' || st === 'manual' || st === 'applied') {
            $('updNotes').innerHTML = notes;
            $('updNotes').hidden = notes === '';
        }

        if (st === 'available') {
            if (d.msg === 'shell_gap') {
                // 版本号已经是最新的，只是新界面文件没跟过来（上一次更新跑的是旧脚本）
                updSay('版本已是 v' + local + '，但新界面文件还缺 ' + (d.gap || '几') + ' 个。点「自动更新」补齐，补完重开就是新界面；本机数据都保留。', 'warn');
                $('btnUpdApply').hidden = false;
                updShowLink(d.link);
                setStatus('检查更新：新界面文件待补齐');
            } else {
                updSay('发现新版本 v' + remote + '（当前 v' + local + '）。点「自动更新」下载并替换，约 1~2 分钟，期间别关工具箱；本机数据都会保留。', 'warn');
                $('btnUpdApply').hidden = false;
                updShowLink(d.link);
                setStatus('检查更新：发现 v' + remote);
            }
        } else if (st === 'manual') {
            updSay('网盘上已发布 v' + remote + '（当前 v' + local + '）。「自动更新」走 GitHub 下载；连不上就点下面的下载页手动换。', 'warn');
            $('btnUpdApply').hidden = false;
            updShowLink(d.link);
            setStatus('检查更新：网盘已发布 v' + remote);
        } else if (st === 'applied') {
            // 盘上已经是新的了：先别再摆「自动更新」，重开后再检查一次就好
            $('btnUpdApply').hidden = true;
            if (remote) {
                upd.version = remote;
                $('verChip').textContent = 'v' + remote;
            }
            var detail = d.detail || '';
            if (d.msg === 'shell_gap_filled') {
                // 版本没变，只是把新界面文件补上：不写成“已更新到 vX”
                updSay('新界面文件已补齐（共替换 ' + (d.files || '0') + ' 个文件）；关掉工具箱重新打开，默认就是新界面了。', 'ok');
                setStatus('新界面文件已补齐');
            } else if (detail) {
                updSay('已更新到 v' + (remote || upd.version) + '，共替换 ' + (d.files || '0') + ' 个文件，但有文件没换成（' +
                    updShort(detail) + '）；重开工具箱后再点一次「检查更新」补齐。', 'warn');
            } else {
                updSay('已更新到 v' + (remote || upd.version) + '，共替换 ' + (d.files || '0') + ' 个文件；关掉工具箱重开就生效。', 'ok');
            }
            setStatus('更新完成：v' + (remote || upd.version));
        } else if (st === 'latest') {
            updSay('已是最新版本 v' + local + '。', 'ok');
            setStatus('检查更新：已是最新 v' + local);
        } else if (st === 'local_newer') {
            updSay('本地 v' + local + ' 比远程 v' + remote + ' 还新，不用更新。', '');
            setStatus('检查更新：本地比远程新');
        } else {
            var msg = d.msg || '';
            if (msg === 'pan_empty') {
                updSay('网盘里还没看到新包，GitHub 也没读到新版本；多半是刚发布还没传完，过十分钟再检查一次。', 'err');
            } else if (msg === 'package_stale') {
                updSay('网盘上已经是 v' + remote + '，但能自动下载的包还是旧的；没动你的文件，免得换回旧版。可以点下面的下载页手动换。', 'err');
            } else if (msg === 'local_version_missing') {
                updSay('读不到本地版本（工具箱目录里缺 CHANGELOG.md），没法比对。', 'err');
            } else {
                updSay('没能检查更新：网络不通，或被安全软件拦了工具箱的后台任务。' +
                    (d.detail ? '（' + updShort(d.detail) + '）' : ''), 'err');
            }
            updShowLink(d.link);
            setStatus('检查更新失败');
        }
    }

    // 结果文件每步整份重写：读到过程态只换状态行，读到终态才结算。gen 挡住上一轮迟到的回调。
    function updPollStart(gen, timeoutMs) {
        var deadline = Date.now() + timeoutMs;
        upd.timer = setInterval(function () {
            if (gen !== upd.gen) { updStopPoll(); return; }
            if (Date.now() > deadline) {
                updSettle({ status: 'error', local: upd.version, detail: '脚本没有在限定时间内留下结果' });
                return;
            }
            bridge.call('fs.read', { path: updStatePath() }).then(function (text) {
                if (gen !== upd.gen || !text) { return; }
                var d = updParse(text);
                var st = d.status || '';
                if (st === 'checking') { updSay('正在检查更新…', ''); return; }
                if (st === 'downloading') { updSay('正在下载新版本…', ''); return; }
                if (st === 'extracting') { updSay('正在解压…', ''); return; }
                if (st === 'applying') { updSay('正在替换文件…', ''); return; }
                if (st !== '') { updSettle(d); }
            }).catch(function () { });
        }, 700);
    }

    function updRun(mode) {
        if (upd.busy) { return; }
        if (!bridge.live) { toast('预览模式：检查更新要接上工具箱壳才能用', true); return; }
        if (!upd.root) { toast('还没拿到工具箱目录，稍后再试', true); return; }

        upd.busy = true;
        var gen = ++upd.gen;
        // 检查：网盘 + GitHub，给 150 秒；更新：下载 + 解压 + 替换，给 330 秒
        var timeoutMs = mode === 'apply' ? 330000 : 150000;
        if (mode === 'apply') {
            updSay('正在连 GitHub 下载新版本，请不要关闭工具箱…', '');
        } else {
            updSay('正在检查更新…', '');
        }
        updReset();
        updBusyUi(true);

        // 先清空结果文件再起轮询：清空是异步的，先轮询会读到上一轮留下的终态
        writeFile(updStatePath(), '').catch(function () { }).then(function () {
            if (gen !== upd.gen) { return null; }
            updPollStart(gen, timeoutMs);
            var apply = mode === 'apply';
            // 壳内置更新任务；老壳（不认识 task.run）才回退 ps1
            return bridge.call('task.run', {
                task: 'upd',
                mode: apply ? 'apply' : 'check',
                'no-cloud': apply ? '1' : '',
                root: upd.root,
                out: updStatePath()
            }).catch(function () {
                var args = ['-Mode', apply ? 'apply' : 'check'];
                if (apply) {
                    // 整包只有 GitHub 拿得到，网盘只肯报版本（与经典版一致）
                    args.push('-NoCloud');
                }
                args.push('-Root', upd.root, '-OutFile', updStatePath());
                return bridge.call('ps.run', {
                    script: 'app/ocr/update_toolbox.ps1',
                    args: args,
                    timeoutMs: timeoutMs
                });
            });
        }).then(function () {
            if (gen !== upd.gen) { return null; }
            return bridge.call('fs.read', { path: updStatePath() });
        }).then(function (text) {
            if (gen !== upd.gen || !upd.busy) { return; }
            if (!text) {
                updSettle({ status: 'error', local: upd.version, detail: '更新脚本没有留下结果文件' });
                return;
            }
            updSettle(updParse(text));
        }).catch(function (e) {
            if (gen !== upd.gen || !upd.busy) { return; }
            updSettle({ status: 'error', local: upd.version, detail: (e && e.message) || '脚本没能跑起来' });
        });
    }

    function updUseInfo(info) {
        upd.root = info.root || '';
        upd.version = info.version || '';
        if (upd.version) {
            updSay('当前版本 v' + upd.version + '，还没检查更新。', '');
        }
        updAutoMaybe();
    }

    function initUpdate() {
        $('updAuto').addEventListener('change', updAutoSave);
        updAutoLoad();
        $('btnUpdCheck').addEventListener('click', function () { updRun('check'); });
        $('btnUpdApply').addEventListener('click', function () {
            if (!window.confirm('现在从 GitHub 下载并替换工具箱文件？本机数据都会保留，更新完要重开工具箱才生效。')) { return; }
            updRun('apply');
        });
        $('btnUpdLink').addEventListener('click', function () {
            var url = upd.link || UPD_SHARE;
            if (bridge.live) {
                bridge.call('shell.open', { target: url }).catch(function () { toast('打不开下载页', true); });
            } else {
                window.open(url, '_blank');
            }
        });
    }

    // ---------------- 维护公告 ----------------

    // 协议照抄经典版 Mnt*：官网列表 mhxy.163.com/news/update/，每条 a.newitem 的标题里
    // “N年N月N日”就是维护日（发布时间在 span 里）。维护日 ≥ 本周周二的公告算“本周已出”。
    var NEWS_LIST = 'https://mhxy.163.com/news/update/';
    var NEWS_CFG = 'app/data/maint_news.txt';
    var NEWS_SHOT_HTML = 'app/data/news_shot.html';
    var NEWS_SHOT_PNG = 'app/data/news_shot.png';
    var NEWS_SHOT_OUT = 'app/data/news_shot.txt';
    var NEWS_SHOT_SCRIPT = 'app/ocr/share_shot.ps1';
    var NEWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
    var NEWS_PRESET = [2, 5, 10, 15, 30, 45, 60];

    var news = {
        auto: false, min: 10, busy: false, queried: false, err: '', lastAt: 0, nextAt: 0,
        items: [], hit: false, date: '', target: '', title: '', url: '', recent: '',
        hist: [], histOpen: false,
        viewUrl: '', viewTitle: '', viewDate: '',
        artUrl: '', artTitle: '', artPub: '', artBody: '',
        shotBusy: false
    };

    function newsClampMin(v) {
        if (!/^\d+$/.test(String(v).trim())) { return 10; }
        var n = Number(String(v).trim());
        if (n < 1) { n = 1; }
        if (n > 1440) { n = 1440; }
        return n;
    }

    function newsHm(ts) {
        var d = new Date(ts || Date.now());
        return p2(d.getHours()) + ':' + p2(d.getMinutes());
    }

    function newsDateCn(iso) {
        var d = parseIsoDate(iso);
        return d ? (d.getMonth() + 1) + '月' + d.getDate() + '日（周' + '日一二三四五六'.charAt(d.getDay()) + '）' : iso;
    }

    function newsDateShort(iso) {
        var d = parseIsoDate(iso);
        return d ? (d.getMonth() + 1) + '月' + d.getDate() + '日' : iso;
    }

    // 本周周二（周一..周三前算将要来的，周四之后算刚过去的；周日回退到上周二，与经典版一致）
    function newsNextTuesday() {
        var d = new Date();
        var wd = d.getDay() === 0 ? 7 : d.getDay();
        d.setDate(d.getDate() + 2 - wd);
        return isoDate(d);
    }

    function newsEsc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function newsText(el) {
        return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    }

    // 标题里的“2026年12月1日”是维护日；同一行里同一天的公告只算一次
    function newsTitleDate(text) {
        var m = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(String(text));
        if (!m) { return ''; }
        var iso = m[1] + '-' + p2(Number(m[2])) + '-' + p2(Number(m[3]));
        return parseIsoDate(iso) ? iso : '';
    }

    // 用 DOMParser 拆列表：比经典版的逐段正则稳，也不依赖内部标签顺序
    function newsParseList(html) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var links = doc.querySelectorAll('a.newitem');
        var items = [];
        for (var i = 0; i < links.length && items.length < 20; i++) {
            var href = links[i].getAttribute('href') || '';
            if (href.indexOf('/news/update/') < 0) { continue; }
            var tit = links[i].querySelector('.tit');
            var full = newsText(tit || links[i]);
            var date = newsTitleDate(full);
            if (!date) { continue; }
            var title = full;
            if (tit) {
                var clone = tit.cloneNode(true);
                Array.prototype.forEach.call(clone.querySelectorAll('span'), function (s) {
                    s.parentNode.removeChild(s);
                });
                title = newsText(clone);
            }
            var span = links[i].querySelector('span');
            var pub = newsText(span);
            var url;
            try { url = new URL(href, NEWS_LIST).href; } catch (e) { continue; }
            items.push({ date: date, title: title, url: url, pub: pub });
        }
        items.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
        return items;
    }

    // 命中：维护日 ≥ 本周周二里日期最大的一条；往期：按日期去重最近 5 次，命中的那条不占名额
    function newsPick(items) {
        news.target = newsNextTuesday();
        news.hit = false;
        news.date = '';
        news.title = '';
        news.url = '';
        news.recent = '';
        var best = '';
        items.forEach(function (it) {
            if (it.date > news.recent) { news.recent = it.date; }
            if (it.date >= news.target && it.date > best) {
                best = it.date;
                news.hit = true;
                news.date = it.date;
                news.title = it.title;
                news.url = it.url;
            }
        });
        var hist = [];
        var seen = 0;
        var last = '';
        for (var i = 0; i < items.length; i++) {
            if (items[i].date !== last) {
                if (seen >= 5) { break; }
                seen++;
                last = items[i].date;
                if (items[i].date !== news.date) { hist.push(items[i]); }
            }
        }
        news.hist = hist;
    }

    // 状态三段：正在查 / 失败 / 未查 / 已出 / 未出，下面固定跟提示与往期，不随状态跳动
    function newsPaintStatus(busyText) {
        var main = '';
        var cls = 'news-status';
        var hint = '';
        if (busyText) {
            main = busyText;
        } else if (news.err) {
            main = '查询失败：' + news.err + '（' + newsHm(news.lastAt) + '）';
            cls += ' err';
        } else if (!news.queried) {
            main = '点「立即刷新」查一次';
        } else if (news.hit) {
            main = newsDateCn(news.date) + '公告已出 · ' + newsHm(news.lastAt) + ' 刷新';
            cls += ' ok';
        } else {
            main = newsDateCn(news.target) + '公告还没出 · 最新 ' + newsDateShort(news.recent) +
                ' · ' + newsHm(news.lastAt) + ' 刷新';
            cls += ' warn';
            hint = '官网每周二停机维护，公告一般在周一放出，勾上「自动刷新」就不用盯着';
        }
        $('newsStatus').textContent = main;
        $('newsStatus').className = cls;
        $('newsHint').textContent = hint;
        $('newsHint').hidden = !hint;
        $('btnNewsCheck').disabled = news.busy;
        $('newsLink').hidden = !news.hit;
        if (news.hit) {
            $('newsLink').textContent = news.title;
            $('newsLink').title = news.url + '（点开看正文）';
        }
        newsPaintHist();
    }

    function newsPaintHist() {
        var box = $('newsHist');
        if (!news.hist.length || !news.queried || news.err) {
            box.hidden = true;
            box.innerHTML = '';
            return;
        }
        var html = '<div class="news-hist-head" id="newsHistHead"><span>往期公告（' + news.hist.length + '）</span><span>' +
            (news.histOpen ? '收起' : '展开') + '</span></div><div class="news-hist-body" id="newsHistBody"' +
            (news.histOpen ? '' : ' hidden') + '>';
        news.hist.forEach(function (it, i) {
            html += '<button class="news-hist-item" data-hist="' + i + '">' + newsDateCn(it.date) + ' · ' +
                newsEsc(it.title) + '</button>';
        });
        box.innerHTML = html + '</div>';
        box.hidden = false;
    }

    function newsFail(msg) {
        news.busy = false;
        news.queried = true;
        news.lastAt = Date.now();
        news.nextAt = news.lastAt + news.min * 60000;
        news.err = msg;
        newsPaintStatus('');
    }

    function newsCheck() {
        if (news.busy) { return; }
        if (!bridge.live) { toast('预览模式抓不了官网，请在工具箱里打开', true); return; }
        news.busy = true;
        news.err = '';
        newsPaintStatus('正在查询维护公告…');
        bridge.call('http.get', {
            url: NEWS_LIST,
            timeoutMs: 20000,
            headers: { 'User-Agent': NEWS_UA, 'Cache-Control': 'no-cache' }
        }).then(function (html) {
            if (typeof html !== 'string' || html.length < 500) { throw new Error('列表页内容不完整'); }
            var items = newsParseList(html);
            if (!items.length) { throw new Error('列表页里没找到公告条目'); }
            news.items = items;
            newsPick(items);
            news.busy = false;
            news.queried = true;
            news.lastAt = Date.now();
            news.nextAt = news.lastAt + news.min * 60000;
            news.err = '';
            newsPaintStatus('');
        }).catch(function (e) {
            newsFail((e && e.message) || '请求官网时出错');
        });
    }

    // 15 秒心跳：只在开了自动刷新、没在查、且到了下次该查的时刻才发请求
    function newsTick() {
        if (!news.auto || news.busy) { return; }
        if (Date.now() < news.nextAt) { return; }
        newsCheck();
    }

    function newsLoadCfg() {
        if (!bridge.live) {
            news.auto = false;
            news.min = 10;
            news.nextAt = Date.now() + news.min * 60000;
            newsPaintCfg();
            return Promise.resolve();
        }
        return bridge.call('fs.read', { path: NEWS_CFG }).then(function (text) {
            var map = {};
            String(text || '').split(/\r?\n/).forEach(function (line) {
                var p = line.indexOf('=');
                if (p > 0) { map[line.slice(0, p).trim().toLowerCase()] = line.slice(p + 1).trim(); }
            });
            news.auto = map.auto === '1';
            news.min = newsClampMin(map.min);
            news.nextAt = Date.now() + news.min * 60000;
            newsPaintCfg();
        }).catch(function () {
            news.auto = false;
            news.min = 10;
            news.nextAt = Date.now() + news.min * 60000;
            newsPaintCfg();
        });
    }

    function newsSaveCfg() {
        if (!bridge.live) { return; }
        writeFile(NEWS_CFG, 'auto=' + (news.auto ? '1' : '0') + '\r\nmin=' + news.min + '\r\n').catch(function () { });
    }

    // 预设值直接选中；其他值算自定义，选中“自定义”并把输入框亮出来
    function newsPaintCfg() {
        $('newsAuto').checked = news.auto;
        var preset = NEWS_PRESET.indexOf(news.min) >= 0;
        $('newsEvery').value = preset ? String(news.min) : 'custom';
        $('newsMin').value = preset ? '' : String(news.min);
        $('newsMin').hidden = preset;
        $('newsMin').disabled = preset;
    }

    // ---------- 公告正文 ----------

    // 正文块脱敏：去脚本/框架/样式，去事件属性与 javascript:，并把相对地址改成绝对地址
    function newsClean(html, base) {
        var doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
        ['script', 'iframe', 'frame', 'noscript', 'object', 'embed', 'style', 'link', 'meta'].forEach(function (tag) {
            Array.prototype.forEach.call(doc.querySelectorAll(tag), function (el) {
                el.parentNode.removeChild(el);
            });
        });
        function abs(v) {
            if (!v || /^(data|mailto):/i.test(v)) { return v; }
            try { return new URL(v, base).href; } catch (e) { return v; }
        }
        Array.prototype.forEach.call(doc.querySelectorAll('*'), function (el) {
            Array.prototype.slice.call(el.attributes).forEach(function (a) {
                var n = a.name.toLowerCase();
                if (n.indexOf('on') === 0) { el.removeAttribute(a.name); return; }
                if (n === 'src' || n === 'href' || n === 'poster') {
                    var v = abs(a.value);
                    v = v.replace(/https?:\/\/f\.xyq\.netease\.com\//i, 'https://xyq-f.netease.com/forum/');
                    el.setAttribute(a.name, v);
                }
            });
        });
        // 点链接会整窗跳去带脚本的页面，正文里只留文字
        Array.prototype.forEach.call(doc.querySelectorAll('a'), function (a) {
            a.removeAttribute('href');
            a.removeAttribute('target');
        });
        // 网易图片 CDN 校验 Referer：来源是工具箱虚拟主机时直接 403，带上不发送来源才给图
        Array.prototype.forEach.call(doc.querySelectorAll('img'), function (img) {
            img.setAttribute('referrerpolicy', 'no-referrer');
        });
        return doc.body.innerHTML;
    }

    function newsExtract(html, base) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var box = doc.querySelector('.artText');
        var title = doc.querySelector('.artTitleText');
        var pub = doc.querySelector('.artDate');
        return {
            body: newsClean(box ? box.innerHTML : '', base),
            title: newsText(title),
            pub: newsText(pub)
        };
    }

    function newsOpen(url, title, date) {
        if (!url) { return; }
        news.viewUrl = url;
        news.viewTitle = title;
        news.viewDate = date;
        $('newsTitle').textContent = '维护公告 · ' + newsDateCn(date);
        $('newsPub').textContent = '';
        $('newsBody').innerHTML = '<p class="news-loading">公告加载中，请稍候……</p>';
        $('newsDlg').hidden = false;
        if (news.artUrl === url && news.artBody) { newsPaintArticle(); return; }
        newsFetchArticle(url);
    }

    function newsFetchArticle(url) {
        if (!bridge.live) {
            $('newsBody').innerHTML = '<p class="news-loading err">预览模式抓不了正文，请在工具箱里打开。</p>';
            return;
        }
        bridge.call('http.get', {
            url: url, timeoutMs: 20000, headers: { 'User-Agent': NEWS_UA }
        }).then(function (html) {
            var art = newsExtract(html, url);
            if (!art.body || art.body.length < 100) { throw new Error('正文没解析出来'); }
            news.artUrl = url;
            news.artBody = art.body;
            news.artTitle = art.title || news.viewTitle;
            news.artPub = art.pub;
            if (news.viewUrl === url) { newsPaintArticle(); }
        }).catch(function (e) {
            if (news.viewUrl !== url) { return; }
            $('newsBody').innerHTML = '<p class="news-loading err">' +
                newsEsc((e && e.message) || '正文获取失败') + '，请点「浏览器打开」看原文。</p>';
        });
    }

    function newsPaintArticle() {
        $('newsTitle').textContent = '维护公告 · ' + newsDateCn(news.viewDate);
        $('newsPub').textContent = news.artPub;
        $('newsBody').innerHTML = news.artBody;
        $('btnNewsShot').textContent = '复制长图';
        $('btnNewsShot').disabled = news.shotBusy;
    }

    function newsClose() {
        $('newsDlg').hidden = true;
        news.viewUrl = '';
    }

    // 长图页：固定 900 宽、自带 utf-8 声明（文件无 BOM，IE 会按 GBK 读），末尾附原文地址
    function newsShotPage() {
        var css = "html{overflow:hidden;}" +
            "body{margin:0;padding:18px 22px;font-family:'Microsoft YaHei';font-size:15px;line-height:1.8;color:#333333;background-color:#ffffff;}" +
            "img{max-width:100%;height:auto;}" +
            "p{margin:10px 0;}" +
            "h2{font-size:16px;color:#7a4fb5;margin:18px 0 8px;padding-bottom:4px;border-bottom:1px solid #e5dff2;}" +
            "h3{font-size:15px;color:#4a4a4a;margin:14px 0 6px;}" +
            "table{border-collapse:collapse;max-width:100%;}" +
            "td,th{border:1px solid #dddddd;padding:4px 8px;font-size:14px;}" +
            ".news-shot-h{font-size:17px;font-weight:bold;color:#2f3b4a;margin-bottom:4px;}" +
            ".news-shot-pub{font-size:12px;color:#888888;margin-bottom:12px;}" +
            ".news-shot-src{margin-top:20px;padding-top:10px;border-top:1px dashed #dddddd;font-size:12px;color:#999999;word-break:break-all;}" +
            "ol{margin:6px 0 6px 22px;padding:0;}" +
            "li{margin:5px 0;}";
        return '<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8">' +
            '<base href="' + newsEsc(news.artUrl) + '"><style>' + css + '</style></head><body>' +
            '<div class="news-shot-h">' + newsEsc(news.artTitle) + '</div>' +
            (news.artPub ? '<div class="news-shot-pub">' + newsEsc(news.artPub) + '</div>' : '') +
            news.artBody +
            '<div class="news-shot-src">原文：' + newsEsc(news.artUrl) + '</div></body></html>';
    }

    function newsShotDone(msg, isErr) {
        news.shotBusy = false;
        $('btnNewsShot').textContent = '复制长图';
        $('btnNewsShot').disabled = false;
        toast(msg, !!isErr);
    }

    function newsShot() {
        if (news.shotBusy) { return; }
        if (!news.artBody || news.artUrl !== news.viewUrl) { toast('正文还在加载，等一两秒再点', true); return; }
        if (!bridge.live) { toast('预览模式生成不了长图', true); return; }
        news.shotBusy = true;
        $('btnNewsShot').textContent = '生成中…';
        $('btnNewsShot').disabled = true;
        writeFile(NEWS_SHOT_HTML, newsShotPage()).then(function () {
            return bridge.call('ps.run', {
                script: NEWS_SHOT_SCRIPT,
                args: ['-Html', NEWS_SHOT_HTML, '-Png', NEWS_SHOT_PNG, '-OutFile', NEWS_SHOT_OUT, '-Width', '900'],
                timeoutMs: 120000
            });
        }).then(function () {
            return bridge.call('fs.read', { path: NEWS_SHOT_OUT });
        }).then(function (text) {
            var map = {};
            String(text || '').split(/\r?\n/).forEach(function (line) {
                var p = line.indexOf('=');
                if (p > 0) { map[line.slice(0, p).trim().toLowerCase()] = line.slice(p + 1).trim(); }
            });
            if (map.status !== 'ok') { newsShotDone('长图生成失败：' + (map.msg || '原因未知'), true); return; }
            var size = (Number(map.w) || 0) + '×' + (Number(map.h) || 0);
            if (map.clip === '1') {
                newsShotDone(map.clipped === '1'
                    ? '长图已复制（' + size + '），正文太长尾部被截断，完整内容看原文'
                    : '长图已复制（' + size + '）');
                return;
            }
            // 脚本没能放进剪贴板（被占用）：用壳自己的剪贴板命令补一次
            bridge.call('clip.image', { path: NEWS_SHOT_PNG }).then(function () {
                newsShotDone('长图已复制（' + size + '）');
            }, function () {
                newsShotDone('长图已存到 app\\data\\news_shot.png，但没能放进剪贴板', true);
            });
        }).catch(function (e) {
            newsShotDone('长图生成失败：' + ((e && e.message) || '脚本没能跑起来'), true);
        });
    }

    function newsCopyLink() {
        if (!news.viewUrl) { return; }
        if (bridge.live) {
            bridge.call('clip.text', { text: news.viewUrl }).then(function () {
                toast('已复制公告链接');
            }, function () {
                toast('复制被拦截，原文地址：' + news.viewUrl, true);
            });
            return;
        }
        window.prompt('手动复制公告链接：', news.viewUrl);
    }

    function newsOpenExternal() {
        if (!news.viewUrl) { return; }
        if (bridge.live) {
            bridge.call('shell.open', { target: news.viewUrl }).catch(function () {
                toast('打不开浏览器', true);
            });
            return;
        }
        window.open(news.viewUrl, '_blank');
    }

    function initNews() {
        newsPaintStatus('');
        newsLoadCfg();

        $('btnNewsCheck').addEventListener('click', newsCheck);
        $('newsAuto').addEventListener('change', function () {
            news.auto = this.checked;
            newsSaveCfg();
            if (news.auto) {
                news.nextAt = Date.now() + news.min * 60000;
                // 勾上就顺手查一次，不然得等一个间隔才看得出效果
                setTimeout(function () { if (news.auto && !news.busy) { newsCheck(); } }, 300);
            }
            newsPaintStatus('');
        });
        $('newsEvery').addEventListener('change', function () {
            if (this.value === 'custom') {
                $('newsMin').hidden = false;
                $('newsMin').disabled = false;
                $('newsMin').value = String(news.min);
                $('newsMin').focus();
                $('newsMin').select();
                return;
            }
            news.min = newsClampMin(this.value);
            newsSaveCfg();
            newsPaintCfg();
            news.nextAt = Date.now() + news.min * 60000;
            newsPaintStatus('');
        });
        // 自定义间隔只认回车：失焦不提交，免得手滑打个字就把刷新频率改了
        $('newsMin').addEventListener('keydown', function (e) {
            if (e.key !== 'Enter') { return; }
            e.preventDefault();
            var v = this.value.trim();
            if (v === '' || !/^\d+$/.test(v)) { newsPaintCfg(); return; }
            news.min = newsClampMin(v);
            newsSaveCfg();
            newsPaintCfg();
            news.nextAt = Date.now() + news.min * 60000;
            newsPaintStatus('');
        });
        $('newsLink').addEventListener('click', function () {
            newsOpen(news.url, news.title, news.date);
        });
        $('newsHist').addEventListener('click', function (e) {
            if (e.target.closest('#newsHistHead')) {
                news.histOpen = !news.histOpen;
                newsPaintHist();
                return;
            }
            var btn = e.target.closest('[data-hist]');
            if (btn) {
                var it = news.hist[Number(btn.dataset.hist)];
                if (it) { newsOpen(it.url, it.title, it.date); }
            }
        });
        $('btnNewsCopyLink').addEventListener('click', newsCopyLink);
        $('btnNewsOpen').addEventListener('click', newsOpenExternal);
        $('btnNewsShot').addEventListener('click', newsShot);
        $('btnNewsClose').addEventListener('click', newsClose);

        setInterval(newsTick, 15000);
    }

    // ---------------- 神器攻略（序章 / 起 / 转 / 合） ----------------

    // 条目与分组照抄经典版 arrShenqi / arrSqGroups：分组里的数字是起始条目下标，顺序就是显示顺序。
    // 03 墨魂笔之踪按用户要求换成 3DM 那一篇（游侠的旧链接已失效）。
    var SQ_ITEMS = [
        ['序章', 'https://gl.ali213.net/html/2023-12/1270483.html'],
        ['01 黄金甲之谜', 'https://gl.ali213.net/html/2024-8/1487223.html'],
        ['02 泪痕碗之念', 'https://ol.3dmgame.com/gl/213803.html'],
        ['03 墨魂笔之踪', 'https://ol.3dmgame.com/gl/213804.html'],
        ['04 月光草之逝', 'https://ol.3dmgame.com/gl/213809.html'],
        ['05 轩辕剑之陨', 'https://gl.ali213.net/html/2024-9/1488319.html'],
        ['06 千机锁之梏', 'https://ol.3dmgame.com/gl/213817.html'],
        ['07 清泽谱之惠', 'https://ol.3dmgame.com/gl/213821.html'],
        ['08 独弦琴之思', 'https://gl.ali213.net/html/2024-9/1488517.html'],
        ['09 星斗盘之约', 'https://gl.ali213.net/html/2024-9/1489779.html'],
        ['10 华光玉之伤', 'https://gl.ali213.net/html/2024-9/1490861.html'],
        ['11 天罡印之谋', 'https://gl.ali213.net/html/2024-9/1491603.html'],
        ['12 噬魂齿之争', 'https://ol.3dmgame.com/gl/213834.html'],
        ['13 昆仑镜之忆', 'https://gl.ali213.net/html/2023-12/1258467.html'],
        ['14 明火珠之影', 'https://gl.ali213.net/html/2024-9/1491643.html'],
        ['15 四神鼎之怨', 'https://ol.3dmgame.com/gl/213838.html'],
        ['16 玲珑结之愿', 'https://gl.ali213.net/html/2024-9/1491681.html'],
        ['17 莫愁铃之恩', 'https://gl.ali213.net/html/2024-9/1491713.html'],
        ['18 鸿蒙石之鉴', 'https://gl.ali213.net/html/2024-7/1461647.html'],
        ['19 魔息角之怒', 'https://gl.ali213.net/html/2024-6/1417185.html'],
        ['转01 重铸黄金甲', 'https://gl.ali213.net/html/2024-9/1491743.html'],
        ['转02 情葬泪痕碗', 'https://gl.ali213.net/html/2024-9/1492343.html'],
        ['转03 义绝墨魂笔', 'https://gl.ali213.net/html/2024-9/1492395.html'],
        ['转04 历劫月光草', 'https://gl.ali213.net/html/2024-9/1492421.html'],
        ['转05 命殒轩辕剑', 'https://gl.ali213.net/html/2024-9/1492491.html'],
        ['转06 迷踪清泽谱', 'https://gl.ali213.net/html/2024-7/1461721.html'],
        ['转07 悲瑟独弦琴', 'https://gl.ali213.net/html/2024-9/1492573.html'],
        ['转08 魂印星斗盘', 'https://gl.ali213.net/html/2024-7/1461587.html'],
        ['转09 忧思华光玉', 'https://gl.ali213.net/html/2024-9/1492819.html'],
        ['转10 诡夺天罡印', 'https://gl.ali213.net/html/2024-9/1492863.html'],
        ['转11 魔灭噬魂齿', 'https://gl.ali213.net/html/2024-9/1492941.html'],
        ['转12 神归昆仑镜', 'https://gl.ali213.net/html/2024-9/1494873.html'],
        ['转13 离焰明火珠', 'https://gl.ali213.net/html/2024-9/1495085.html'],
        ['转14 计斗四神鼎', 'https://gl.ali213.net/html/2024-9/1495135.html'],
        ['转15 觅影玲珑结', 'https://gl.ali213.net/html/2024-9/1495231.html'],
        ['合01 噬魂迷勇志', 'https://gl.ali213.net/html/2024-9/1495269.html'],
        ['合02 万怨出四神', 'https://gl.ali213.net/html/2024-9/1495391.html'],
        ['合03 侠意问清泽', 'https://gl.ali213.net/html/2024-6/1424439.html'],
        ['合04 独弦绝悲音', 'https://gl.ali213.net/html/2024-9/1495433.html'],
        ['合05 烈义锻天罡', 'https://gl.ali213.net/html/2024-6/1425447.html'],
        ['合06 玲珑系相思', 'https://gl.ali213.net/html/2024-9/1495473.html'],
        ['合07 金甲碎雄图', 'https://gl.ali213.net/html/2024-9/1495517.html'],
        ['合08 月光洗离恨', 'https://gl.ali213.net/html/2024-9/1495959.html'],
        ['合09 痴念拭泪痕', 'https://gl.ali213.net/html/2024-9/1496027.html'],
        ['合10 星斗成哀谶', 'https://gl.ali213.net/html/2024-6/1416303.html'],
        ['合11 昆仑启镜心', 'https://gl.ali213.net/html/2024-2/1329307.html'],
        ['合12 秉笔绘墨魂', 'https://gl.ali213.net/html/2024-9/1496163.html'],
        ['合13 明火焚傲骨', 'https://gl.ali213.net/html/2024-9/1496193.html'],
        ['合14 剑胆铸轩辕', 'https://gl.ali213.net/html/2024-9/1496229.html'],
        ['合15 如梦前尘', 'https://gl.ali213.net/html/2024-10/1528669.html']
    ];

    var SQ_GROUPS = [
        ['序章', 0],
        ['神器任务·起', 1],
        ['神器任务·转', 20],
        ['神器任务·合', 35]
    ];

    // 正文容器：游侠桌面版是 .c-detail，3DM 桌面版是 .warp_center、移动版是 .detaile_cont；
    // 所有站都改版或链接失效时这里取不到东西，就让用户点「浏览器打开」看原文。
    var SQ_CONTAINERS = ['.c-detail', '.warp_center', '.detaile_cont'];

    var sq = { idx: -1, url: '', title: '', gen: 0, cache: {} };

    function sqHost(url) {
        if (String(url).indexOf('ali213') >= 0) { return '游侠网'; }
        if (String(url).indexOf('3dmgame') >= 0) { return '3DM'; }
        return '';
    }

    // 分组标题 + 胶囊按钮；当前打开的那条高亮，方便接着往下看
    function sqRender() {
        var html = '';
        SQ_GROUPS.forEach(function (g, gi) {
            var end = gi + 1 < SQ_GROUPS.length ? SQ_GROUPS[gi + 1][1] : SQ_ITEMS.length;
            html += '<div class="sq-group"><div class="sq-group-head">' + newsEsc(g[0]) +
                '<span>' + (end - g[1]) + ' 篇</span></div><div class="sq-group-list">';
            for (var i = g[1]; i < end; i++) {
                html += '<button class="sq-item' + (i === sq.idx ? ' is-on' : '') + '" data-sq="' + i +
                    '">' + newsEsc(SQ_ITEMS[i][0]) + '</button>';
            }
            html += '</div></div>';
        });
        $('sqLinks').innerHTML = html;
    }

    // 正文清洗复用公告那一套：去脚本 / 去事件属性 / 链接只留文字 / 图片不发送来源
    function sqExtract(html, base) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var box = null;
        for (var i = 0; i < SQ_CONTAINERS.length && !box; i++) {
            box = doc.querySelector(SQ_CONTAINERS[i]);
        }
        if (!box) { return ''; }
        return newsClean(box.innerHTML, base);
    }

    function sqOpen(i) {
        var it = SQ_ITEMS[i];
        if (!it) { return; }
        sq.idx = i;
        sq.url = it[1];
        sq.title = it[0];
        sq.gen++;
        sqRender();
        $('sqDlgTitle').textContent = sq.title;
        $('sqDlgPub').textContent = sqHost(sq.url);
        $('sqDlg').hidden = false;
        if (sq.cache[sq.url]) {
            $('sqBody').innerHTML = sq.cache[sq.url];
            $('sqBody').scrollTop = 0;
            return;
        }
        $('sqBody').innerHTML = '<p class="news-loading">攻略加载中，请稍候……</p>';
        sqFetch(i, sq.gen);
    }

    function sqFetch(i, gen) {
        if (!bridge.live) {
            $('sqBody').innerHTML = '<p class="news-loading err">预览模式抓不了攻略正文，请在工具箱里打开。</p>';
            return;
        }
        var url = SQ_ITEMS[i][1];
        bridge.call('http.get', {
            url: url, timeoutMs: 25000, headers: { 'User-Agent': NEWS_UA }
        }).then(function (html) {
            if (gen !== sq.gen) { return; }
            var body = typeof html === 'string' && html.length > 500 ? sqExtract(html, url) : '';
            if (!body || body.length < 200) {
                $('sqBody').innerHTML = '<p class="news-loading err">这篇攻略的正文没取到（页面可能改版了），' +
                    '请点「浏览器打开」看原文。</p>';
                return;
            }
            sq.cache[url] = body;
            $('sqBody').innerHTML = body;
            $('sqBody').scrollTop = 0;
        }).catch(function (e) {
            if (gen !== sq.gen) { return; }
            $('sqBody').innerHTML = '<p class="news-loading err">' +
                newsEsc((e && e.message) || '攻略获取失败') + '，请点「浏览器打开」看原文。</p>';
        });
    }

    function sqOpenExternal() {
        if (!sq.url) { toast('先点开一篇攻略', true); return; }
        if (bridge.live) {
            bridge.call('shell.open', { target: sq.url }).catch(function () {
                toast('打不开浏览器', true);
            });
            return;
        }
        window.open(sq.url, '_blank');
    }

    function initShenqi() {
        sqRender();
        $('sqLinks').addEventListener('click', function (e) {
            var btn = e.target.closest('.sq-item');
            if (btn) { sqOpen(Number(btn.dataset.sq)); }
        });
        $('btnSqOpen').addEventListener('click', sqOpenExternal);
        $('btnSqClose').addEventListener('click', function () { $('sqDlg').hidden = true; });
    }

    // ---------------- 捉鬼定位 ----------------

    // 规律来自玩家经验总结：真坐标始终落在假坐标 X、Y 各 ±50 之内，约 70% 落在对角那一侧。
    // 判定优先级：地图特例 → 角落锁死（都 <50 / 都 >150）→ 贴边（X<50 / Y<50）→ 对角。
    // 与经典版 CalcGhost 一一对应，改规则时两边一起改。w/h 是该场景的游戏坐标上限。
    var GHOST_MAPS = [
        { id: 'jy', name: '建邺城', w: 287, h: 143 },
        { id: 'al', name: '傲来国', w: 223, h: 150 },
        { id: 'cs', name: '长寿村', w: 160, h: 209 },
        { id: 'zz', name: '朱紫国', w: 192, h: 119 },
        { id: 'bx', name: '宝象国', w: 159, h: 119 },
        { id: 'xl', name: '西梁女国', w: 163, h: 123 },
        { id: 'ne', name: '女儿村', w: 127, h: 143 },
        { id: 'pt', name: '普陀山', w: 95, h: 71 },
        { id: 'wz', name: '五庄观', w: 99, h: 74 },
        { id: 'jnyw', name: '江南野外', w: 159, h: 119 },
        { id: 'dtjw', name: '大唐境外', w: 639, h: 118 },
        { id: 'hgs', name: '花果山', w: 159, h: 119 },
        { id: 'd3', name: '地狱迷宫三层', w: 119, h: 89 },
        { id: 'h1', name: '海底迷宫一层', w: 63, h: 47 },
        { id: 'qls', name: '麒麟山', w: 190, h: 142 },
        { id: 'bj', name: '北俱芦洲', w: 227, h: 169 },
        { id: 'tg', name: '天宫', w: 251, h: 167 },
        { id: 'byd', name: '波月洞', w: 95, h: 143 },
        { id: 'wzs', name: '碗子山', w: 95, h: 190 },
        { id: 'nw', name: '女娲神迹', w: 191, h: 142 }
    ];

    var GHOST_SCRIPT = 'app/ocr/ghost_monitor.ps1';
    var GHOST_REGION_PS1 = 'app/ocr/ocr_region.ps1';
    var GHOST_CFG = 'app/data/ghost_config.txt';
    var GHOST_OUT = 'app/data/ghost_monitor.txt';
    var GHOST_STOP = 'app/data/ghost_stop.txt';
    var GHOST_PID = 'app/data/ghost_pid.txt';
    var GHOST_QUEST = 'app/data/ghost_quest.txt';
    var GHOST_REGION = 'app/data/ghost_region.txt';
    var GHOST_POLL_MS = 700;
    var GHOST_INTERVAL_MS = 900;

    var ghost = {
        root: '',
        rangeOn: false,
        rx1: 0, rx2: 0, ry1: 0, ry2: 0,
        half: '', fx: -1, fy: -1,
        last: null,
        cfg: { proc: '', pin: '', pinLabel: '', rx: -1, ry: -1, rw: 0, rh: 0 },
        mon: { on: false, stopping: false, pid: 0, lastEof: '', miss: 0, stopWait: 0, timer: 0 },
        winBusy: false
    };

    function ghostEsc(s) {
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function ghostMapIndex(id) {
        for (var i = 0; i < GHOST_MAPS.length; i++) {
            if (GHOST_MAPS[i].id === id) { return i; }
        }
        return 0;
    }

    function ghostMapById(id) { return GHOST_MAPS[ghostMapIndex(id)]; }

    // 纯计算：给定场景与假坐标，返回方向、范围、提示
    function ghostCompute(mapId, x, y) {
        var r = { x1: x - 50, x2: x + 50, y1: y - 50, y2: y + 50, dir: '', rate: '', half: '', eye: false, tips: '' };
        if (r.x1 < 0) { r.x1 = 0; }
        if (r.y1 < 0) { r.y1 = 0; }
        if (mapId === 'wz' || mapId === 'pt') {
            r.dir = '左下角'; r.half = 'ld'; r.rate = '准确率很高';
            r.tips = '★五庄观、普陀山的鬼基本都在假坐标左下角，不管假坐标在哪都先扫左下';
        } else if ((mapId === 'cs' || mapId === 'bx') && x > 50 && x < 150 && y > 50 && y < 150) {
            r.eye = true;
            r.tips = '★长寿村/宝象国房屋多、绕路远，X、Y 又都在 50~150 之间，直接开眼往往更省时间';
            if (x < y) { r.dir = '左上角'; r.half = 'lu'; r.rate = '约 70%'; }
            else if (x > y) { r.dir = '右下角'; r.half = 'rd'; r.rate = '约 70%'; }
            else { r.dir = '左下角'; r.half = 'ld'; r.rate = 'X=Y 时优先左下'; }
        } else if (x < 50 && y < 50) {
            r.dir = '左下角'; r.half = 'ld'; r.rate = '经验规律';
            r.x1 = 0; r.y1 = 0;
            if (r.x2 > 50) { r.x2 = 50; }
            if (r.y2 > 50) { r.y2 = 50; }
            r.tips = '★X、Y 都小于 50，真坐标只会出现在 50 以下，直接在左下角找';
        } else if (x > 150 && y > 150) {
            r.dir = '右上角'; r.half = 'ru'; r.rate = '经验规律';
            if (r.x1 < 150) { r.x1 = 150; }
            if (r.y1 < 150) { r.y1 = 150; }
            r.tips = '★X、Y 都大于 150，真坐标只会出现在 150 以上，直接在右上角找';
        } else if (x < 50) {
            r.dir = '左侧（优先左下）'; r.half = 'ld'; r.rate = '经验规律';
            if (r.x2 > x) { r.x2 = x; }
            r.tips = '★X 小于 50：鬼只会出现在 X 更小的左侧，纵向上下都可能';
        } else if (y < 50) {
            r.dir = '下侧（优先左下）'; r.half = 'ld'; r.rate = '经验规律';
            r.tips = '★Y 小于 50：纵向几乎不变，主要沿 X 轴左右找';
        } else if (x < y) {
            r.dir = '左上角'; r.half = 'lu'; r.rate = '约 70%';
            r.tips = '★X 小于 Y：鬼大概率在假坐标左上角<br>★若左上角是地图外或空地，改到左下角找';
        } else if (x > y) {
            r.dir = '右下角'; r.half = 'rd'; r.rate = '约 70%';
            r.tips = '★X 大于 Y：鬼大概率在假坐标右下角<br>★若右下角是地图外或空地，改到右上角或左下角找';
        } else {
            r.dir = '左下角'; r.half = 'ld'; r.rate = 'X=Y 时方向不明确';
            r.tips = '★X 等于 Y 时规律不明确，先扫左下角，找不到再开眼';
        }
        return r;
    }

    function ghostPaintResult(r) {
        var html = '<table class="ghost-table"><thead><tr><th>项目</th><th>结果</th></tr></thead><tbody>';
        html += '<tr><td>优先搜索</td><td><b class="ghost-dir">' + r.dir + '</b>（' + r.rate + '）</td></tr>';
        html += '<tr><td>搜索范围</td><td>X ' + r.x1 + ' ~ ' + r.x2 + ' · Y ' + r.y1 + ' ~ ' + r.y2 + '</td></tr>';
        html += '<tr><td>搜索提示</td><td>' + r.tips + '</td></tr>';
        html += '<tr><td>是否开眼</td><td>' + (r.eye ? '<b class="ghost-eye">建议直接开眼</b>（绕路比找鬼慢）'
            : '先按上面的方向找，找不到再开眼') + '</td></tr>';
        html += '</tbody></table>';
        $('ghostResult').innerHTML = html;
        $('ghostResult').hidden = false;
    }

    // 地图：游戏坐标 X 向右、Y 向上，所以像素 y = (mapH - y) * scale
    function ghostPxX(gx, sc) { return Math.round(gx * sc); }
    function ghostPxY(gy, mapH, sc) { return Math.round((mapH - gy) * sc); }

    function ghostDim(l, t, w, h) {
        if (w <= 0 || h <= 0) { return ''; }
        return '<div class="ghost-dim" style="left:' + l + 'px;top:' + t + 'px;width:' + w + 'px;height:' + h + 'px"></div>';
    }

    // 整图压暗，只留假坐标 ±50 的窗口；窗口内按 half 画概率红块，橙点标假坐标
    function ghostRenderMap(mapId, x, y, half) {
        var box = $('ghostMapBox');
        var map = ghostMapById(mapId);
        ghost.last = { id: mapId, x: x, y: y, half: half };
        box.hidden = false;
        var boxW = box.clientWidth;
        if (!boxW || boxW < 60) { box.hidden = true; return; }
        var sc = boxW / map.w;
        var boxH = Math.round(map.h * sc);
        var over = x > map.w || y > map.h;
        var hint = $('ghostMapHint');
        hint.hidden = !over;
        if (over) {
            hint.textContent = '假坐标超出该场景范围（X 0~' + map.w + '，Y 0~' + map.h + '），图示已按边界显示。';
        }
        // 坐标大幅超出地图时窗口宽高会算成负数（整图全黑），绘图前先钳到地图内
        var dx = Math.min(Math.max(x, 0), map.w);
        var dy = Math.min(Math.max(y, 0), map.h);
        var gx1 = Math.max(dx - 50, 0), gx2 = Math.min(dx + 50, map.w);
        var gy1 = Math.max(dy - 50, 0), gy2 = Math.min(dy + 50, map.h);
        var wx1 = ghostPxX(gx1, sc), wx2 = ghostPxX(gx2, sc);
        var wy1 = ghostPxY(gy2, map.h, sc), wy2 = ghostPxY(gy1, map.h, sc);
        var quads = { lu: [-50, 0, 0, 50], ru: [0, 50, 0, 50], ld: [-50, 0, -50, 0], rd: [0, 50, -50, 0] };
        var q = quads[half];
        var html = '<img class="ghost-map-img" id="ghostMapImg" src="https://cdn.175lg.com/map/' + map.id + '.png" alt="">';
        html += ghostDim(0, 0, boxW, wy1);
        html += ghostDim(0, wy2, boxW, boxH - wy2);
        html += ghostDim(0, wy1, wx1, wy2 - wy1);
        html += ghostDim(wx2, wy1, boxW - wx2, wy2 - wy1);
        if (q) {
            var qx1 = Math.max(dx + q[0], 0), qx2 = Math.min(dx + q[1], map.w);
            var qy1 = Math.max(dy + q[2], 0), qy2 = Math.min(dy + q[3], map.h);
            if (qx2 > qx1 && qy2 > qy1) {
                html += '<div class="ghost-red" style="left:' + ghostPxX(qx1, sc) + 'px;top:' + ghostPxY(qy2, map.h, sc) +
                    'px;width:' + (ghostPxX(qx2, sc) - ghostPxX(qx1, sc)) + 'px;height:' +
                    (ghostPxY(qy1, map.h, sc) - ghostPxY(qy2, map.h, sc)) + 'px"></div>';
            }
        }
        html += '<div class="ghost-range" style="left:' + wx1 + 'px;top:' + wy1 + 'px;width:' + (wx2 - wx1) +
            'px;height:' + (wy2 - wy1) + 'px"></div>';
        html += '<div class="ghost-dot" style="left:' + (ghostPxX(dx, sc) - 4) + 'px;top:' +
            (ghostPxY(dy, map.h, sc) - 4) + 'px"></div>';
        html += '<div class="ghost-map-note" id="ghostMapNote" hidden>底图加载失败（需联网），按范围框找即可</div>';
        box.style.height = boxH + 'px';
        box.innerHTML = html;
        var img = $('ghostMapImg');
        if (img) {
            img.style.width = boxW + 'px';
            img.style.height = boxH + 'px';
            img.addEventListener('error', function () {
                img.hidden = true;
                var note = $('ghostMapNote');
                if (note) { note.hidden = false; }
            });
        }
    }

    function ghostRuleHtml() {
        var rows = [
            ['X &lt; Y', '左上角（约 70%）'],
            ['X &gt; Y', '右下角（约 70%）'],
            ['X、Y 都 &lt; 50', '左下角（真坐标也在 50 以下）'],
            ['X、Y 都 &gt; 150', '右上角（真坐标也在 150 以上）'],
            ['X &lt; 50', '左侧：X 只会更小，Y 上下都可能'],
            ['Y &lt; 50', '下侧：纵向几乎不变，主要沿 X 左右找'],
            ['五庄观、普陀山', '直接左下角，准确率很高'],
            ['长寿村、宝象国 且 X、Y 均在 50~150', '房屋多绕路远，建议直接开眼'],
            ['通用范围', '真坐标始终在假坐标 X、Y 各 ±50 以内'],
            ['地图读法', '亮框 = ±50 范围；红块 = 概率最高的那一块；橙点 = 假坐标']
        ];
        var html = '<table class="ghost-table"><thead><tr><th>假坐标情况</th><th>鬼大致位置</th></tr></thead><tbody>';
        rows.forEach(function (row) {
            html += '<tr><td>' + row[0] + '</td><td>' + row[1] + '</td></tr>';
        });
        return html + '</tbody></table>';
    }

    function ghostCalcRun() {
        var mapId = $('ghostMap').value || GHOST_MAPS[0].id;
        var x = num($('ghostX').value);
        var y = num($('ghostY').value);
        if (x === null || x === undefined || x < 0) {
            toast('请输入有效的假坐标 X（非负数字）', true);
            $('ghostX').focus();
            return null;
        }
        if (y === null || y === undefined || y < 0) {
            toast('请输入有效的假坐标 Y（非负数字）', true);
            $('ghostY').focus();
            return null;
        }
        x = Math.round(x);
        y = Math.round(y);
        var r = ghostCompute(mapId, x, y);
        ghost.rx1 = r.x1;
        ghost.rx2 = r.x2;
        ghost.ry1 = r.y1;
        ghost.ry2 = r.y2;
        ghost.half = r.half;
        ghost.fx = x;
        ghost.fy = y;
        ghost.rangeOn = true;
        ghostPaintResult(r);
        ghostRenderMap(mapId, x, y, r.half);
        // 范围变了就得重启监控，否则提示按旧范围报
        if (ghost.mon.on) { ghostHalt('搜索范围已更新，已停止监控，请重新点「坐标实时监控」', ''); }
        return r;
    }

    function ghostMapRedraw() {
        if (String($('ghostX').value).trim() === '' || String($('ghostY').value).trim() === '') {
            $('ghostMapBox').hidden = true;
            $('ghostMapHint').hidden = true;
            $('ghostResult').hidden = true;
            ghost.last = null;
            return;
        }
        ghostCalcRun();
    }

    // ---------- 监控：状态与配置 ----------

    function ghostStatus(text, cls) {
        var el = $('ghostMonStatus');
        el.textContent = text;
        el.className = 'ghost-mon-status' + (cls ? ' ' + cls : '');
    }

    function ghostPaintBtn() {
        var btn = $('btnGhostMon');
        if (ghost.mon.on) {
            btn.textContent = '■ 停止监控';
            btn.className = 'btn ghost-stop';
        } else {
            btn.textContent = '▶ 坐标实时监控';
            btn.className = 'btn primary';
        }
        btn.disabled = ghost.mon.stopping;
    }

    function ghostPinText() {
        if (ghost.cfg.pinLabel) { return ghost.cfg.pinLabel; }
        if (ghost.cfg.pin) { return '角色 ' + ghost.cfg.pin; }
        return '自动';
    }

    function ghostDirText(key) {
        var map = {
            dir_left: '往左走', dir_right: '往右走', dir_up: '往上走', dir_down: '往下走',
            dir_lu: '往左上走', dir_ru: '往右上走', dir_ld: '往左下走', dir_rd: '往右下走'
        };
        return map[key] || '';
    }

    function ghostQuadText(half) {
        var map = { lu: '左上角', ru: '右上角', ld: '左下角', rd: '右下角' };
        return map[half] || '';
    }

    function ghostPaintStatusIdle() {
        if (ghost.mon.on) { return; }
        var c = ghost.cfg;
        var text;
        if (c.pin) {
            text = '未开启 · 已锁定窗口：' + ghostPinText();
            if (c.rw > 0 && c.rh > 0) { text += ' · 自定义区域 ' + c.rw + '×' + c.rh; }
        } else if (c.rw > 0 && c.rh > 0) {
            text = '未开启 · 自定义区域 ' + c.rw + '×' + c.rh + '（可点「微调坐标区域」恢复自动）';
        } else {
            text = '未开启 · 自动跟随当前游戏窗口的左上角坐标';
        }
        ghostStatus(text, '');
    }

    // 脚本参数用绝对路径：ps.spawn 的工作目录是工具箱根，绝对路径能避开工作目录差异
    function ghostAbs(rel) {
        if (!ghost.root) { return rel; }
        return ghost.root.replace(/[\\\/]+$/, '') + '\\' + rel.replace(/\//g, '\\');
    }

    function ghostLoadCfg() {
        if (!bridge.live) { return Promise.resolve(); }
        return bridge.call('fs.read', { path: GHOST_CFG }).then(function (text) {
            var c = { proc: '', pin: '', pinLabel: ghost.cfg.pinLabel, rx: -1, ry: -1, rw: 0, rh: 0 };
            String(text || '').split(/\r?\n/).forEach(function (line) {
                var p = line.indexOf('=');
                if (p <= 0) { return; }
                var key = line.slice(0, p).trim();
                var val = line.slice(p + 1).trim();
                if (key === 'proc') {
                    c.proc = val;
                } else if (key === 'pin') {
                    c.pin = val;
                } else if (key === 'region') {
                    var seg = val.split(',');
                    if (seg.length === 4) {
                        var rx = num(seg[0]), ry = num(seg[1]), rw = num(seg[2]), rh = num(seg[3]);
                        if (rx !== null && rx !== undefined) { c.rx = rx; }
                        if (ry !== null && ry !== undefined) { c.ry = ry; }
                        if (rw !== null && rw !== undefined) { c.rw = rw; }
                        if (rh !== null && rh !== undefined) { c.rh = rh; }
                    }
                }
            });
            ghost.cfg = c;
            ghostPaintStatusIdle();
            // 拿到配置后对一次窗口列表：锁定的号要是已经关了，这里会顺手回到自动
            ghostWinRefresh();
        }).catch(function () {
            ghostPaintStatusIdle();
        });
    }

    // 只动 pin / region，proc 那行原样留着（监控脚本按它找游戏进程）
    function ghostSaveCfg() {
        if (!bridge.live) { return Promise.resolve(); }
        var c = ghost.cfg;
        var text = '';
        if (c.proc) { text += 'proc=' + c.proc + '\r\n'; }
        if (c.pin) { text += 'pin=' + c.pin + '\r\n'; }
        text += 'region=' + c.rx + ',' + c.ry + ',' + c.rw + ',' + c.rh + '\r\n';
        return writeFile(GHOST_CFG, text).catch(function () { });
    }

    // ---------- 监控：多开窗口列表 ----------

    function ghostWinRefresh() {
        if (!bridge.live || ghost.winBusy) { return; }
        ghost.winBusy = true;
        bridge.call('win.list', {}).then(function (d) {
            ghost.winBusy = false;
            ghostWinFill((d && d.list) || []);
        }).catch(function () {
            ghost.winBusy = false;
            ghostStatus('没取到游戏窗口列表，稍后再点一次「刷新窗口」（反复失败多半是安全软件拦了 PowerShell，见 README）', 'warn');
        });
    }

    function ghostWinFill(list) {
        var sel = $('ghostWin');
        var pin = String(ghost.cfg.pin || '');
        // 当初锁定的那个窗口已经不在了（关掉了 / 换了号）：自动回到“跟随前台”，否则监控会
        // 一直等一个不存在的窗口。列表为空（启动时还没取到）时不动配置，避免误清。
        if (pin !== '' && list.length > 0 && !list.some(function (it) { return it.key === pin; })) {
            ghost.cfg.pin = '';
            ghost.cfg.pinLabel = '';
            pin = '';
            ghostSaveCfg();
            setStatus('原来锁定的窗口已关闭，改回自动跟随当前游戏窗口');
            ghostPaintStatusIdle();
        }
        var html = '<option value="">自动（当前前台游戏窗口）</option>';
        list.forEach(function (it) {
            if (!it.key) { return; }
            var label = it.label + ' · ' + it.size + (it.min ? '（已最小化）' : '');
            if (it.key === pin) {
                ghost.cfg.pinLabel = it.label;
            }
            html += '<option value="' + ghostEsc(it.key) + '">' + ghostEsc(label) + '</option>';
        });
        sel.innerHTML = html;
        sel.value = pin;
    }

    function ghostWinPick() {
        var sel = $('ghostWin');
        var opt = sel.options[sel.selectedIndex];
        var key = opt ? opt.value : '';
        ghost.cfg.pin = key;
        ghost.cfg.pinLabel = key ? String(opt.textContent).split(' · ')[0] : '';
        ghostSaveCfg();
        if (ghost.mon.on) {
            ghostHalt('已锁定窗口：' + ghostPinText() + '，按新窗口重新识别…', '');
            setTimeout(ghostStart, 400);
        } else {
            ghostPaintStatusIdle();
        }
    }

    // ---------- 监控：启动 / 轮询 / 停止 ----------

    function ghostClearTimer() {
        if (ghost.mon.timer) {
            clearTimeout(ghost.mon.timer);
            ghost.mon.timer = 0;
        }
    }

    function ghostMonitorArgs() {
        var a = ['-X1', ghost.rx1, '-X2', ghost.rx2, '-Y1', ghost.ry1, '-Y2', ghost.ry2,
            '-FakeX', ghost.fx, '-FakeY', ghost.fy, '-Half', ghost.half || 'ld',
            '-Interval', GHOST_INTERVAL_MS,
            '-OutFile', ghostAbs(GHOST_OUT),
            '-StopFile', ghostAbs(GHOST_STOP),
            '-PidFile', ghostAbs(GHOST_PID),
            '-TextFile', ghostAbs('app/ocr/ghost_texts.txt'),
            '-ConfigFile', ghostAbs(GHOST_CFG)];
        if (ghost.cfg.rw > 0 && ghost.cfg.rh > 0) {
            a.push('-RelX', ghost.cfg.rx, '-RelY', ghost.cfg.ry, '-RelW', ghost.cfg.rw, '-RelH', ghost.cfg.rh);
        }
        if (ghost.cfg.pin) { a.push('-PinId', ghost.cfg.pin); }
        return a.map(String);
    }

    function ghostToggle() {
        if (ghost.mon.stopping) { return; }
        if (ghost.mon.on) { ghostStop(); return; }
        ghostQuestThenStart();
    }

    // 点“坐标实时监控”先读一次右侧任务栏：读到捉鬼 / 鬼王就自动填场景和假坐标，读不到再用已有范围
    function ghostQuestThenStart() {
        if (!bridge.live) {
            toast('预览模式跑不了监控，请在工具箱里打开', true);
            return;
        }
        ghostQuestRead().then(function (res) {
            if (res && res.status === 'choose') {
                ghostAskTask(res);
                return;
            }
            if (res && res.quest === '1' && res.scene && Number(res.fakex) >= 0 && Number(res.fakey) >= 0) {
                ghostFillFromQuest(res);
                return;
            }
            if (ghost.rangeOn) {
                ghostStart();
                return;
            }
            ghostPaintStatusIdle();
            toast('没读到捉鬼任务：先在游戏里接任务，或手动填假坐标后点「计算坐标区域」', true);
        });
    }

    function ghostQuestRead() {
        ghostStatus('正在读取游戏右侧任务栏（捉鬼 / 鬼王）…', '');
        var args = ['-ReadQuest', '-QuestTimeout', '2500', '-OutFile', ghostAbs(GHOST_QUEST),
            '-TextFile', ghostAbs('app/ocr/ghost_texts.txt'), '-ConfigFile', ghostAbs(GHOST_CFG)];
        if (ghost.cfg.pin) { args.push('-PinId', ghost.cfg.pin); }
        return bridgeCall('fs.delete', { path: GHOST_QUEST }).then(function () {
            return bridge.call('ps.spawn', { script: GHOST_SCRIPT, args: args });
        }).then(function () {
            // 脚本自己最多读 2.5 秒，再叠上一次 OCR 耗时，这里给 6 秒余量
            return new Promise(function (resolve) {
                var tries = 0;
                function tick() {
                    tries++;
                    bridge.call('fs.read', { path: GHOST_QUEST }).then(function (text) {
                        if (text && ghostEofTicks(text)) { resolve(ghostMeta(text)); return; }
                        if (tries >= 15) { resolve(null); return; }
                        setTimeout(tick, 400);
                    }).catch(function () {
                        if (tries >= 15) { resolve(null); return; }
                        setTimeout(tick, 400);
                    });
                }
                setTimeout(tick, 500);
            });
        }).catch(function () { return null; });
    }

    function ghostFillFromQuest(res) {
        var idx = ghostMapIndex(res.scene);
        $('ghostMap').value = GHOST_MAPS[idx].id;
        $('ghostX').value = String(res.fakex);
        $('ghostY').value = String(res.fakey);
        ghostCalcRun();
        ghostStatus('已按' + ghostTaskName(res.task) + '任务填入 ' + GHOST_MAPS[idx].name + ' ' + res.fakex + ',' + res.fakey, 'ok');
        ghostStart();
    }

    function ghostTaskName(kind) { return kind === 'king' ? '鬼王' : '捉鬼'; }

    // 两个任务同时在任务栏里：让玩家点一个，取消就什么都不启动
    function ghostAskTask(res) {
        var body = $('ghostPickBody');
        body.innerHTML = '';
        [res.opt1, res.opt2].forEach(function (raw) {
            var p = String(raw || '').split('|');
            if (p.length < 4) { return; }
            var idx = ghostMapIndex(p[1]);
            var btn = document.createElement('button');
            btn.className = 'btn ghost ghost-pick-btn';
            btn.innerHTML = '<b>' + ghostEsc(ghostTaskName(p[0])) + '</b><span>' +
                ghostEsc(GHOST_MAPS[idx].name) + ' ' + ghostEsc(p[2] + ',' + p[3]) + '</span>';
            btn.addEventListener('click', function () {
                $('ghostPickDlg').hidden = true;
                ghostFillFromQuest({ task: p[0], scene: p[1], fakex: Number(p[2]), fakey: Number(p[3]) });
            });
            body.appendChild(btn);
        });
        $('ghostPickDlg').hidden = false;
    }

    function ghostStart() {
        if (ghost.mon.on || ghost.mon.stopping) { return; }
        if (!bridge.live) {
            toast('预览模式跑不了监控，请在工具箱里打开', true);
            return;
        }
        if (!ghost.rangeOn) {
            toast('请先填假坐标并点「计算坐标区域」，监控用那次算出的范围判断有没有到', true);
            return;
        }
        var oldPid = ghost.mon.pid;
        ghostClearTimer();
        var chain = Promise.resolve();
        if (oldPid) {
            chain = chain.then(function () {
                return bridge.call('ps.kill', { pid: oldPid, script: GHOST_SCRIPT });
            }).catch(function () { });
        }
        chain.then(function () { return bridgeCall('fs.delete', { path: GHOST_STOP }); })
            .then(function () { return bridgeCall('fs.delete', { path: GHOST_OUT }); })
            .then(function () {
                return bridge.call('ps.spawn', { script: GHOST_SCRIPT, args: ghostMonitorArgs() });
            })
            .then(function (d) {
                ghost.mon.pid = (d && d.pid) || 0;
                ghost.mon.on = true;
                ghost.mon.lastEof = '';
                ghost.mon.miss = 0;
                ghostPaintBtn();
                ghostStatus(ghost.cfg.rw > 0 ? '正在启动…切到游戏窗口后自动读取自定义区域'
                    : '正在启动…切到游戏窗口后自动读取左上角坐标', '');
                ghost.mon.timer = setTimeout(ghostPoll, 900);
            })
            .catch(function (e) {
                ghost.mon.on = false;
                ghostPaintBtn();
                ghostStatus('启动失败：' + ((e && e.message) || '脚本没跑起来'), 'err');
            });
    }

    function ghostEofTicks(text) {
        var m = /EOF\t(\d+)/.exec(String(text || ''));
        return m ? m[1] : '';
    }

    function ghostMeta(text) {
        var out = {};
        String(text || '').split(/\r?\n/).forEach(function (line) {
            var p = line.split('\t');
            if (p.length >= 3 && p[0] === 'META') { out[p[1]] = p.slice(2).join('\t'); }
        });
        return out;
    }

    // 每 700ms 读一次结果文件；EOF 时间戳变了说明脚本又跑完一轮
    function ghostPoll() {
        if (!ghost.mon.on) { return; }
        bridge.call('fs.read', { path: GHOST_OUT }).then(function (text) {
            if (!ghost.mon.on) { return; }
            var tick = ghostEofTicks(text);
            if (tick && tick !== ghost.mon.lastEof) {
                ghost.mon.lastEof = tick;
                ghost.mon.miss = 0;
                ghostApply(text);
            } else {
                ghost.mon.miss++;
            }
            if (ghost.mon.miss === 14) { ghostStatus('监控脚本无响应，稍候…', 'warn'); }
            if (ghost.mon.miss >= 45) {
                ghost.mon.on = false;
                ghostPaintBtn();
                ghostStatus('监控已中断（后台脚本无响应），请重新点「坐标实时监控」；反复出现多为安全软件拦了 PowerShell', 'err');
                return;
            }
            ghost.mon.timer = setTimeout(ghostPoll, GHOST_POLL_MS);
        }).catch(function () {
            if (!ghost.mon.on) { return; }
            ghost.mon.miss++;
            ghost.mon.timer = setTimeout(ghostPoll, GHOST_POLL_MS);
        });
    }

    function ghostApply(text) {
        var m = ghostMeta(text);
        var code = m.status || '';
        var coord = m.coord || '';
        var cap = m.cap || '';
        var msg = '';
        var cls = '';
        if (code === 'ok') {
            if (m.inrange === '1') {
                msg = '✓ 已在搜索范围 (' + coord + ')';
                if (ghost.half) { msg += '，找' + ghostQuadText(ghost.half); }
                cls = 'ok';
            } else {
                msg = '⚠ 超出范围 (' + coord + ') ' + ghostDirText(m.dir || '') + ' 还差' + (m.dist || '0') + '格';
                cls = 'warn';
            }
            if (cap === 'window') { msg += ' · 窗口被遮挡也能读'; }
        } else if (code === 'no_coord') {
            msg = '没识别到坐标，稍候自动重试（一直失败可点「微调坐标区域」；也可能是安全软件拦了 PowerShell）';
        } else if (code === 'no_window') {
            msg = '没找到游戏窗口（打开游戏后自动开始）';
        } else if (code === 'minimized') {
            msg = '游戏窗口已最小化';
        } else if (code === 'not_foreground') {
            msg = '切回游戏窗口后自动识别';
        } else if (code === 'pin_lost') {
            msg = '没找到锁定的角色窗口（切到了别的标签页或已关闭），切回后自动继续；也可点「刷新窗口」重选';
        } else if (code === 'pin_hidden') {
            msg = '锁定的窗口不在前台，切回该窗口后再读';
        } else {
            msg = '监控出错：' + (m.error || code || '未知');
            cls = 'err';
        }
        ghostStatus(msg, cls);
    }

    // 停止：先落停止文件让脚本跑完当前一轮自行退出，5 秒内没退再按 PID 终止
    function ghostStop() {
        if (!ghost.mon.on) { return; }
        ghostClearTimer();
        ghost.mon.on = false;
        ghost.mon.stopping = true;
        ghost.mon.stopWait = 0;
        ghostPaintBtn();
        ghostStatus('正在停止…', '');
        bridgeCall('fs.write', { path: GHOST_STOP, text: '' });
        ghost.mon.timer = setTimeout(ghostStopCheck, 500);
    }

    function ghostStopCheck() {
        ghost.mon.stopWait++;
        bridge.call('ps.alive', { pid: ghost.mon.pid }).then(function (d) {
            var alive = !!(d && d.alive);
            if (alive && ghost.mon.stopWait < 10) {
                ghost.mon.timer = setTimeout(ghostStopCheck, 500);
                return;
            }
            ghostFinishStop();
        }).catch(function () {
            ghostFinishStop();
        });
    }

    function ghostFinishStop() {
        var pid = ghost.mon.pid;
        ghost.mon.pid = 0;
        ghost.mon.stopping = false;
        var chain = Promise.resolve();
        if (pid) {
            chain = chain.then(function () {
                return bridge.call('ps.kill', { pid: pid, script: GHOST_SCRIPT });
            }).catch(function () { });
        }
        chain.then(function () { return bridgeCall('fs.delete', { path: GHOST_STOP }); })
            .then(function () {
                ghostPaintBtn();
                ghostPaintStatusIdle();
            });
    }

    // 参数变了（重算范围、换窗口）：不等脚本自己退，直接把旧进程收掉
    function ghostHalt(reason, cls) {
        if (!ghost.mon.on) { return; }
        ghostClearTimer();
        var pid = ghost.mon.pid;
        ghost.mon.on = false;
        ghost.mon.stopping = false;
        ghost.mon.pid = 0;
        ghostPaintBtn();
        bridgeCall('fs.write', { path: GHOST_STOP, text: '' }).then(function () {
            if (!pid) { return null; }
            return bridge.call('ps.kill', { pid: pid, script: GHOST_SCRIPT });
        }).catch(function () { }).then(function () {
            return bridgeCall('fs.delete', { path: GHOST_STOP });
        }).then(function () {
            if (reason) { ghostStatus(reason, cls || ''); }
        });
    }

    // ---------- 监控：框选微调 ----------

    function ghostCalibrate() {
        if (!bridge.live) {
            toast('预览模式跑不了框选，请在工具箱里打开', true);
            return;
        }
        if (ghost.mon.on || ghost.mon.stopping) {
            toast('请先停止监控，再调整坐标区域', true);
            return;
        }
        var args = ['-OutFile', ghostAbs(GHOST_REGION)];
        if (ghost.cfg.proc) { args.push('-ProcName', ghost.cfg.proc); }
        ghostStatus('请在屏幕上拖框选择坐标区域（按 Esc 取消）…', '');
        bridgeCall('fs.delete', { path: GHOST_REGION }).then(function () {
            return bridge.call('ps.spawn', { script: GHOST_REGION_PS1, args: args });
        }).then(function () {
            ghostPollRegion(0);
        }).catch(function (e) {
            ghostStatus('框选没跑起来：' + ((e && e.message) || '脚本报错'), 'err');
        });
    }

    function ghostPollRegion(tries) {
        if (tries > 500) { ghostPaintStatusIdle(); return; }
        bridge.call('fs.read', { path: GHOST_REGION }).then(function (text) {
            var s = String(text || '');
            if (!s) {
                setTimeout(function () { ghostPollRegion(tries + 1); }, 300);
                return;
            }
            var lines = s.split(/\r?\n/);
            for (var i = 0; i < lines.length; i++) {
                var p = lines[i].split('\t');
                if (p[0] === 'CANCEL') { ghostPaintStatusIdle(); return; }
                if (p[0] === 'REL') {
                    if (p.length < 5) { break; }
                    if (Number(p[1]) < 0) {
                        ghostStatus('未找到游戏窗口，无法换算相对区域，请打开游戏后重新框选', 'err');
                        return;
                    }
                    ghost.cfg.rx = Number(p[1]);
                    ghost.cfg.ry = Number(p[2]);
                    ghost.cfg.rw = Number(p[3]);
                    ghost.cfg.rh = Number(p[4]);
                    ghostSaveCfg().then(function () {
                        ghostStatus('自定义区域已保存（' + ghost.cfg.rw + '×' + ghost.cfg.rh + '），点「坐标实时监控」开始', 'ok');
                    });
                    return;
                }
            }
            ghostStatus('框选结果无效，请重试', 'err');
        }).catch(function () {
            setTimeout(function () { ghostPollRegion(tries + 1); }, 300);
        });
    }

    function ghostResetAuto() {
        ghost.cfg.rx = -1;
        ghost.cfg.ry = -1;
        ghost.cfg.rw = 0;
        ghost.cfg.rh = 0;
        ghostSaveCfg().then(function () {
            ghostStatus('已恢复自动识别（取游戏窗口左上角的 X/Y）', 'ok');
        });
    }

    function initGhost() {
        var sel = $('ghostMap');
        GHOST_MAPS.forEach(function (m) {
            var opt = document.createElement('option');
            opt.value = m.id;
            opt.textContent = m.name;
            sel.appendChild(opt);
        });
        $('btnGhostCalc').addEventListener('click', ghostCalcRun);
        ['ghostX', 'ghostY'].forEach(function (id) {
            $(id).addEventListener('keydown', function (e) {
                if (e.key !== 'Enter') { return; }
                e.preventDefault();
                ghostCalcRun();
            });
        });
        sel.addEventListener('change', ghostMapRedraw);
        $('btnGhostRule').addEventListener('click', function () {
            var body = $('ghostRuleBody');
            if (body.hidden) {
                if (!body.innerHTML) { body.innerHTML = ghostRuleHtml(); }
                body.hidden = false;
                this.textContent = '收起';
            } else {
                body.hidden = true;
                this.textContent = '展开';
            }
        });
        $('btnGhostMon').addEventListener('click', ghostToggle);
        $('btnGhostWinRefresh').addEventListener('click', ghostWinRefresh);
        $('ghostWin').addEventListener('change', ghostWinPick);
        $('btnGhostCalib').addEventListener('click', function () { $('ghostCalibDlg').hidden = false; });
        $('btnGhostCalibCancel').addEventListener('click', function () { $('ghostCalibDlg').hidden = true; });
        $('btnGhostCalibAuto').addEventListener('click', function () {
            $('ghostCalibDlg').hidden = true;
            ghostResetAuto();
        });
        $('btnGhostCalibPick').addEventListener('click', function () {
            $('ghostCalibDlg').hidden = true;
            ghostCalibrate();
        });
        $('btnGhostPickCancel').addEventListener('click', function () {
            $('ghostPickDlg').hidden = true;
            ghostPaintStatusIdle();
        });

        ghostPaintBtn();
        ghostWinFill([]);
        ghostLoadCfg();

        // 折叠页里量不到宽度：切到这一页、改变窗口大小时都要按当前宽度重画
        var tab = document.querySelector('.tab[data-pane="ghost"]');
        if (tab) {
            tab.addEventListener('click', function () {
                setTimeout(function () {
                    if (ghost.last) { ghostRenderMap(ghost.last.id, ghost.last.x, ghost.last.y, ghost.last.half); }
                    ghostWinRefresh();
                }, 60);
            });
        }
        var resizeTimer = 0;
        window.addEventListener('resize', function () {
            if (!ghost.last) { return; }
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(function () {
                var pane = $('pane-ghost');
                if (pane && pane.classList.contains('is-active')) {
                    ghostRenderMap(ghost.last.id, ghost.last.x, ghost.last.y, ghost.last.half);
                }
            }, 200);
        });

        if (bridge.live) {
            bridge.call('app.info').then(function (info) {
                ghost.root = (info && info.root) || '';
            }).catch(function () { });
        }
    }

    // ---------------- OCR 答题 ----------------

    var OCR_SCRIPT = 'app/ocr/ocr_answer.ps1';
    var OCR_REGION_PS1 = 'app/ocr/ocr_region.ps1';
    var OCR_ENV_PS1 = 'app/ocr/env_check.ps1';
    var OCR_TIKU = 'app/ocr_tiku.txt';
    var OCR_CFG = 'app/data/ocr_config.txt';
    var OCR_OVERLAY = 'app/data/ocr_overlay.txt';
    // 结果文件放 app/data：经典版用 %TEMP% 的 gadget_ocr_*，两套界面各跑各的不打架
    var OCR_OUT = 'app/data/ocr_result.txt';
    var OCR_WATCH_OUT = 'app/data/ocr_watch.txt';
    var OCR_STOP = 'app/data/ocr_stop.txt';
    var OCR_PID = 'app/data/ocr_pid.txt';
    var OCR_REGION = 'app/data/ocr_region.txt';
    var OCR_ENV_OUT = 'app/data/ocr_env.txt';
    var OCR_ENV_OK = 'app/data/env_ok.txt';
    var OCR_WATCH_MS = 700;
    var OCR_WATCH_POLL_MS = 700;
    var OCR_RUN_POLL_MS = 200;
    var OCR_RUN_TRIES = 90;          // 单次识别最多等 18 秒
    var OCR_WATCH_BREAK = 42;        // 实时模式 42 轮（约 30 秒）没有新一轮就判定后台脚本挂了
    var OCR_WATCH_TIP = '实时识别已开启：切到游戏窗口，认出的答案会浮在游戏窗口上方（半透明、不挡鼠标）；' +
        '按住横幅左上角的小把手可拖动，拖右下角改大小，双击各自复位；本窗口被聚焦时自动暂停；换题后自动刷新。';

    var ocr = {
        root: '',
        tikuText: '',
        tikuLines: [],
        cfg: { proc: '', rx: -1, ry: -1, rw: 0, rh: 0 },
        busy: false,
        calibrating: false,
        envBusy: false,
        watchOn: false,
        stopping: false,
        pid: 0,
        stopWait: 0,
        timer: 0,
        pollCount: 0,
        lastEof: '',
        miss: 0,
        meta: {},
        lines: [],
        hits: {},
        lastStatus: '',
        lastTiku: 0,
        lastLines: 0,
        lastMs: 0,
        answer: '',
        searchText: ''
    };

    function ocrAbs(rel) {
        if (!ocr.root) { return rel; }
        return ocr.root.replace(/[\\\/]+$/, '') + '\\' + rel.replace(/\//g, '\\');
    }

    function ocrClearTimer() {
        if (ocr.timer) {
            clearTimeout(ocr.timer);
            ocr.timer = 0;
        }
    }

    function ocrStatus(text, cls) {
        var el = $('ocrStatus');
        el.textContent = text;
        el.className = 'ocr-status' + (cls ? ' ' + cls : '');
    }

    function ocrPaintRegion() {
        $('ocrRegion').textContent = (ocr.cfg.rw > 0 && ocr.cfg.rh > 0)
            ? '识别区域：自定义 ' + ocr.cfg.rw + '×' + ocr.cfg.rh + '（游戏窗口大小变了要重新框选）'
            : '识别区域：游戏窗口中间（自动）';
    }

    function ocrPaintBtns() {
        var watch = $('btnOcrWatch');
        watch.textContent = ocr.watchOn ? '■ 停止实时' : '▶ 实时识别';
        watch.className = ocr.watchOn ? 'btn ghost-stop' : 'btn ghost';
        watch.disabled = ocr.stopping;
        var lock = ocr.watchOn || ocr.busy || ocr.calibrating || ocr.stopping;
        $('btnOcrRun').disabled = lock;
        $('btnOcrCal').disabled = lock;
        $('btnOcrRegionAuto').disabled = lock;
    }

    function ocrTikuPairs() {
        var pairs = [];
        ocr.tikuLines.forEach(function (line) {
            var s = String(line).trim();
            if (!s || s.charAt(0) === '#') { return; }
            var i = s.indexOf('|');
            if (i < 0) { i = s.indexOf('\t'); }
            var q = i < 0 ? s : s.slice(0, i).trim();
            var a = i < 0 ? '' : s.slice(i + 1).trim();
            if (q) { pairs.push({ q: q, a: a }); }
        });
        return pairs;
    }

    function ocrStatusInfo(extra) {
        var n = ocr.lastTiku || ocrTikuPairs().length;
        var text = (ocr.watchOn ? '实时识别中 · ' : '') + '题库 ' + n + ' 条';
        if (ocr.lastLines) { text += ' · 识别 ' + ocr.lastLines + ' 行 · 耗时 ' + ocr.lastMs + ' ms'; }
        if (n === 0) { text += ' · 未命中时用网页搜索'; }
        if (extra) { text += ' · ' + extra; }
        return text;
    }

    function ocrStatusIdle() {
        if (ocr.watchOn) { return; }
        ocrPaintRegion();
        ocrStatus(ocrStatusInfo(''), '');
    }

    function ocrShow(html, note) {
        $('ocrAnswer').innerHTML = html;
        $('ocrResultCard').hidden = false;
        $('ocrResultNote').textContent = note || '';
    }

    function ocrShowTip(msg) {
        ocrShow('<p class="hint" style="margin:0">' + ghostEsc(msg) + '</p>', '');
    }

    function ocrShowError(msg) {
        ocrShow('<p class="ocr-err">' + ghostEsc(msg) + '</p>', '');
    }

    // ---------- 配置：识别区域 / 浮窗外观 / 题库 ----------

    function ocrLoadCfg() {
        if (!bridge.live) { return Promise.resolve(); }
        return bridge.call('fs.read', { path: OCR_CFG }).then(function (text) {
            var c = { proc: '', rx: -1, ry: -1, rw: 0, rh: 0 };
            String(text || '').split(/\r?\n/).forEach(function (line) {
                var p = line.indexOf('=');
                if (p <= 0) { return; }
                var key = line.slice(0, p).trim();
                var val = line.slice(p + 1).trim();
                if (key === 'proc') {
                    c.proc = val;
                } else if (key === 'region') {
                    var seg = val.split(',');
                    if (seg.length === 4) {
                        var rx = num(seg[0]), ry = num(seg[1]), rw = num(seg[2]), rh = num(seg[3]);
                        if (rx !== null && rx !== undefined) { c.rx = rx; }
                        if (ry !== null && ry !== undefined) { c.ry = ry; }
                        if (rw !== null && rw !== undefined) { c.rw = rw; }
                        if (rh !== null && rh !== undefined) { c.rh = rh; }
                    }
                }
            });
            ocr.cfg = c;
            ocrPaintRegion();
        }).catch(function () { ocrPaintRegion(); });
    }

    // 只动 region，proc 原样留着（脚本靠它找游戏进程）
    function ocrSaveCfg() {
        if (!bridge.live) { return Promise.resolve(); }
        var c = ocr.cfg;
        var text = '';
        if (c.proc) { text += 'proc=' + c.proc + '\r\n'; }
        text += 'region=' + c.rx + ',' + c.ry + ',' + c.rw + ',' + c.rh + '\r\n';
        return writeFile(OCR_CFG, text).catch(function () { });
    }

    // 浮窗外观与脚本共用 ocr_overlay.txt：这里写 a/bg/fg/fs/round/sub，dx/dy/w/h 由脚本回写
    var OCR_LOOK_KEYS = ['a', 'bg', 'fg', 'fs', 'round', 'sub'];

    function ocrOvLoad() {
        if (!bridge.live) { return; }
        bridge.call('fs.read', { path: OCR_OVERLAY }).then(function (text) {
            String(text || '').split(/\r?\n/).forEach(function (line) {
                var p = line.indexOf('=');
                if (p <= 0) { return; }
                var key = line.slice(0, p).trim().toLowerCase();
                var val = line.slice(p + 1).trim();
                if (key === 'a' && val) { $('ocrOvAlpha').value = val; }
                if (key === 'bg') { $('ocrOvBg').value = val; }
                if (key === 'fg') { $('ocrOvFg').value = val; }
                if (key === 'fs' && val) { $('ocrOvFont').value = val; }
                if (key === 'round') { $('ocrOvRound').value = val === '0' ? '0' : '1'; }
                if (key === 'sub') { $('ocrOvSub').value = val === '0' ? '0' : '1'; }
            });
        }).catch(function () { });
    }

    function ocrOvSave() {
        if (!bridge.live) { return; }
        var alpha = $('ocrOvAlpha').value;
        var bg = $('ocrOvBg').value;
        var fg = $('ocrOvFg').value;
        var fs = $('ocrOvFont').value;
        var round = $('ocrOvRound').value;
        var sub = $('ocrOvSub').value;
        bridge.call('fs.read', { path: OCR_OVERLAY }).then(function (text) {
            return String(text || '');
        }, function () { return ''; }).then(function (text) {
            var out = '';
            text.split(/\r?\n/).forEach(function (line) {
                var p = line.indexOf('=');
                if (p <= 0) { return; }
                var key = line.slice(0, p).trim().toLowerCase();
                if (OCR_LOOK_KEYS.indexOf(key) >= 0) { return; }
                if (line.trim() !== '') { out += line.trim() + '\r\n'; }
            });
            out += 'a=' + alpha + '\r\n';
            if (bg) { out += 'bg=' + bg + '\r\n'; }
            if (fg) { out += 'fg=' + fg + '\r\n'; }
            out += 'fs=' + fs + '\r\n';
            out += 'round=' + round + '\r\n';
            out += 'sub=' + sub + '\r\n';
            return writeFile(OCR_OVERLAY, out);
        }).then(function () {
            $('ocrOvHint').textContent = '已保存，识别中立即生效';
        }).catch(function () { });
    }

    function ocrLoadTiku() {
        if (!bridge.live) {
            ocr.tikuText = '';
            ocr.tikuLines = [];
            $('ocrTikuCount').textContent = '题库 0 条';
            return Promise.resolve();
        }
        return bridge.call('fs.read', { path: OCR_TIKU }).then(function (text) {
            ocr.tikuText = String(text || '');
            ocr.tikuLines = ocr.tikuText.split(/\r?\n/);
            $('ocrTikuCount').textContent = '题库 ' + ocrTikuPairs().length + ' 条';
        }).catch(function () {
            ocr.tikuText = '';
            ocr.tikuLines = [];
            $('ocrTikuCount').textContent = '题库 0 条';
        });
    }

    // ---------- 识别一次 ----------

    function ocrAnswerArgs(watch) {
        var a = ['-OutFile', ocrAbs(watch ? OCR_WATCH_OUT : OCR_OUT),
            '-TikuFile', ocrAbs(OCR_TIKU)];
        if (ocr.cfg.proc) { a.push('-ProcName', ocr.cfg.proc); }
        if (ocr.cfg.rw > 0 && ocr.cfg.rh > 0) {
            a.push('-RelX', ocr.cfg.rx, '-RelY', ocr.cfg.ry, '-RelW', ocr.cfg.rw, '-RelH', ocr.cfg.rh);
        }
        if (watch) {
            a.push('-Watch', OCR_WATCH_MS);
            a.push('-StopFile', ocrAbs(OCR_STOP));
            a.push('-PidFile', ocrAbs(OCR_PID));
        }
        return a.map(String);
    }

    function ocrRunOnce() {
        if (!bridge.live) {
            toast('预览模式跑不了识别，请在工具箱里打开', true);
            return;
        }
        if (ocr.watchOn) {
            toast('先停止实时识别，再单次识别', true);
            return;
        }
        if (ocr.busy || ocr.calibrating || ocr.stopping) { return; }
        ocr.busy = true;
        ocr.pollCount = 0;
        ocrPaintBtns();
        ocrStatus(ocrStatusInfo('正在截取游戏画面并识别…'), '');
        ocrShowTip('正在截取游戏画面并识别，请稍候…');
        bridgeCall('fs.delete', { path: OCR_OUT }).then(function () {
            return bridge.call('ps.spawn', { script: OCR_SCRIPT, args: ocrAnswerArgs(false) });
        }).then(function () {
            ocr.timer = setTimeout(ocrPollOnce, OCR_RUN_POLL_MS);
        }).catch(function (e) {
            ocr.busy = false;
            ocrPaintBtns();
            ocrStatus('识别没跑起来：' + ((e && e.message) || '脚本没启动'), 'err');
            ocrShowError('识别没跑起来：' + ((e && e.message) || '脚本没启动'));
        });
    }

    // 单次识别：每 200ms 看一次结果文件，写完（EOF 行）才解析
    function ocrPollOnce() {
        if (!ocr.busy) { return; }
        bridge.call('fs.read', { path: OCR_OUT }).then(function (text) {
            if (!ocr.busy) { return; }
            if (text && /EOF\t\d+/.test(String(text))) {
                ocr.busy = false;
                ocrPaintBtns();
                ocrApply(text);
                return;
            }
            ocrNextPoll();
        }).catch(ocrNextPoll);
    }

    function ocrNextPoll() {
        if (!ocr.busy) { return; }
        ocr.pollCount++;
        if (ocr.pollCount > OCR_RUN_TRIES) {
            ocr.busy = false;
            ocrPaintBtns();
            var msg = '识别超时：先确认游戏窗口处于打开状态；反复超时多半是安全软件拦截了 PowerShell，把工具箱目录加入信任后再试（见 README）。';
            ocrStatus(msg, 'err');
            ocrShowError(msg);
            return;
        }
        ocr.timer = setTimeout(ocrPollOnce, OCR_RUN_POLL_MS);
    }

    // ---------- 实时识别 ----------

    function ocrWatchToggle() {
        if (ocr.stopping) { return; }
        if (ocr.watchOn) { ocrWatchStop(); return; }
        ocrWatchStart();
    }

    function ocrWatchStart() {
        if (!bridge.live) {
            toast('预览模式跑不了实时识别，请在工具箱里打开', true);
            return;
        }
        if (ocr.busy || ocr.stopping || ocr.calibrating) { return; }
        var oldPid = ocr.pid;
        ocrClearTimer();
        var chain = Promise.resolve();
        if (oldPid) {
            chain = chain.then(function () {
                return bridge.call('ps.kill', { pid: oldPid, script: OCR_SCRIPT });
            }).catch(function () { });
        }
        chain.then(function () { return bridgeCall('fs.delete', { path: OCR_STOP }); })
            .then(function () { return bridgeCall('fs.delete', { path: OCR_PID }); })
            .then(function () { return bridgeCall('fs.delete', { path: OCR_WATCH_OUT }); })
            .then(function () {
                return bridge.call('ps.spawn', { script: OCR_SCRIPT, args: ocrAnswerArgs(true) });
            })
            .then(function (d) {
                ocr.pid = (d && d.pid) || 0;
                ocr.watchOn = true;
                ocr.stopping = false;
                ocr.miss = 0;
                ocr.lastEof = '';
                ocr.lastStatus = '';
                ocrPaintBtns();
                ocrStatus(ocrStatusInfo('正在启动…'), '');
                ocrShowTip(OCR_WATCH_TIP);
                ocr.timer = setTimeout(ocrWatchPoll, OCR_WATCH_POLL_MS);
            })
            .catch(function (e) {
                ocr.watchOn = false;
                ocr.pid = 0;
                ocrPaintBtns();
                ocrStatus('实时识别没启动起来：' + ((e && e.message) || '脚本没跑起来'), 'err');
            });
    }

    function ocrEofTicks(text) {
        var m = /EOF\t(\d+)/.exec(String(text || ''));
        return m ? m[1] : '';
    }

    // 每 700ms 读一次结果文件；EOF 时间戳变了说明脚本又跑完一轮
    function ocrWatchPoll() {
        if (!ocr.watchOn) { return; }
        bridge.call('fs.read', { path: OCR_WATCH_OUT }).then(function (text) {
            if (!ocr.watchOn) { return; }
            var tick = ocrEofTicks(text);
            if (tick && tick !== ocr.lastEof) {
                ocr.lastEof = tick;
                ocr.miss = 0;
                ocrApply(text);
            } else {
                ocr.miss++;
            }
            if (ocr.miss === 12) { ocrStatus(ocrStatusInfo('识别脚本无响应，稍候…'), 'warn'); }
            if (ocr.miss >= OCR_WATCH_BREAK) {
                ocrWatchBreak();
                return;
            }
            ocr.timer = setTimeout(ocrWatchPoll, OCR_WATCH_POLL_MS);
        }).catch(function () {
            if (!ocr.watchOn) { return; }
            ocr.miss++;
            ocr.timer = setTimeout(ocrWatchPoll, OCR_WATCH_POLL_MS);
        });
    }

    function ocrWatchStop() {
        if (!ocr.watchOn) { return; }
        ocrClearTimer();
        ocr.watchOn = false;
        ocr.stopping = true;
        ocr.stopWait = 0;
        ocrPaintBtns();
        ocrStatus('正在停止…', '');
        bridgeCall('fs.write', { path: OCR_STOP, text: '' });
        ocr.timer = setTimeout(ocrStopCheck, 500);
    }

    function ocrStopCheck() {
        ocr.stopWait++;
        bridge.call('ps.alive', { pid: ocr.pid, script: OCR_SCRIPT }).then(function (d) {
            if (d && d.alive && ocr.stopWait < 10) {
                ocr.timer = setTimeout(ocrStopCheck, 500);
                return;
            }
            ocrFinishStop();
        }).catch(ocrFinishStop);
    }

    function ocrFinishStop() {
        var pid = ocr.pid;
        ocr.pid = 0;
        ocr.stopping = false;
        var chain = Promise.resolve();
        if (pid) {
            chain = chain.then(function () {
                return bridge.call('ps.kill', { pid: pid, script: OCR_SCRIPT });
            }).catch(function () { });
        }
        chain.then(function () { return bridgeCall('fs.delete', { path: OCR_STOP }); })
            .then(function () { return bridgeCall('fs.delete', { path: OCR_PID }); })
            .then(function () {
                ocrPaintBtns();
                ocrStatusIdle();
                ocrShowTip('实时识别已停止。');
            });
    }

    // 后台脚本长时间没新结果：收掉进程并提示重开
    function ocrWatchBreak() {
        ocrClearTimer();
        var pid = ocr.pid;
        ocr.watchOn = false;
        ocr.pid = 0;
        ocr.stopping = false;
        ocrPaintBtns();
        ocrStatus('实时识别已中断（后台识别脚本无响应），请重新点「实时识别」；反复出现多为安全软件拦了 PowerShell（见 README）', 'err');
        bridgeCall('fs.write', { path: OCR_STOP, text: '' }).then(function () {
            if (!pid) { return null; }
            return bridge.call('ps.kill', { pid: pid, script: OCR_SCRIPT });
        }).catch(function () { }).then(function () {
            return bridgeCall('fs.delete', { path: OCR_STOP });
        });
    }

    // ---------- 结果解析 / 渲染 ----------

    function ocrParse(text) {
        ocr.meta = {};
        ocr.lines = [];
        ocr.hits = {};
        String(text || '').split(/\r?\n/).forEach(function (line) {
            var p = line.split('\t');
            if (p.length < 3) { return; }
            if (p[0] === 'META') {
                ocr.meta[p[1]] = p.slice(2).join('\t');
            } else if (p[0] === 'LINE') {
                ocr.lines.push(p.slice(2).join('\t'));
            } else if (p[0] === 'HIT' && p.length >= 6) {
                ocr.hits[p[1]] = { score: p[2], line: p[3], question: p[4], answer: p.slice(5).join('\t') };
            }
        });
    }

    function ocrApply(text) {
        ocrParse(text);
        var code = ocr.meta.status || 'error';
        if (code === 'ok') {
            if (ocr.meta.tiku) { ocr.lastTiku = Number(ocr.meta.tiku) || ocr.lastTiku; }
            if (ocr.meta.lines) { ocr.lastLines = Number(ocr.meta.lines) || 0; }
            if (ocr.meta.ms) { ocr.lastMs = Number(ocr.meta.ms) || 0; }
            // changed=0：画面跟上一轮一样，答案卡保持不动（省一次重绘，也不闪）
            if (ocr.meta.changed === '0' && ocr.watchOn && ocr.lastStatus === 'ok') {
                ocrStatus(ocrStatusInfo(''), 'ok');
            } else {
                ocrRender();
                ocrStatus(ocrStatusInfo(''), 'ok');
            }
        } else if (code === 'no_window') {
            ocrStatus(ocrStatusInfo('未找到游戏窗口（打开游戏后自动开始）'), 'warn');
        } else if (code === 'minimized') {
            ocrStatus(ocrStatusInfo('游戏窗口已最小化'), 'warn');
        } else if (code === 'not_foreground') {
            ocrStatus(ocrStatusInfo('切到游戏窗口后自动识别'), 'warn');
        } else {
            var msg = ocrErrorText(ocr.meta.error || '');
            ocrStatus('识别失败', 'err');
            ocrShowError(msg);
        }
        ocr.lastStatus = code;
    }

    function ocrErrorText(code) {
        if (code === 'GAME_WINDOW_NOT_FOUND') {
            return '未找到梦幻西游游戏窗口：请先打开游戏，窗口不能最小化（多开时自动取面积最大的那个）。';
        }
        if (code === 'OCR_NO_LANGUAGE_PACK') {
            return '系统缺少中文 OCR 语言包，请在系统设置的「时间和区域 → 语言」中为中文（简体）安装 OCR 可选功能。';
        }
        if (code === 'REGION_INVALID') {
            return '识别区域超出屏幕范围，请重新点「框选识别区域」。';
        }
        if (code) { return '识别失败：' + code; }
        return '识别脚本执行失败，未返回具体原因。最常见的情况是安全软件拦下了 PowerShell 脚本：把工具箱目录加入信任后再试（见 README）。';
    }

    function ocrRender() {
        var hit = ocr.hits['1'];
        var hitLine = hit ? Number(hit.line) : -1;
        var html = '<div class="ocr-answer">';
        if (hit && hit.answer) {
            ocr.answer = hit.answer;
            html += '<p class="ocr-answer-main">建议答案：<b>' + ghostEsc(hit.answer) + '</b></p>';
            html += '<p class="ocr-answer-q">匹配题目：' + ghostEsc(hit.question) + '</p>';
            var meta = '匹配度 ' + Math.round(Number(hit.score) * 100) + '%';
            var alts = [];
            ['2', '3'].forEach(function (k) {
                if (!ocr.hits[k] || !ocr.hits[k].answer) { return; }
                alts.push(ghostEsc(ocr.hits[k].answer) + '（' + Math.round(Number(ocr.hits[k].score) * 100) + '%）');
            });
            if (alts.length) { meta += ' ｜ 备选：' + alts.join('　'); }
            html += '<p class="ocr-answer-meta">' + meta + '</p>';
        } else {
            ocr.answer = '';
            html += '<p class="ocr-answer-main">未命中题库</p>';
            html += '<p class="ocr-answer-meta">可点「网页搜索」直接搜识别到的题目，或点「编辑题库」补充答案。</p>';
        }
        html += '</div>';
        // 网页搜索用最长的一行（通常就是题干）
        ocr.searchText = '';
        ocr.lines.forEach(function (l) {
            var t = String(l).replace(/\s/g, '');
            if (t.length > ocr.searchText.length) { ocr.searchText = t; }
        });
        html += '<div class="ocr-text-head">识别原文（' + ocr.lines.length + ' 行，超出可滚动查看）</div>';
        html += '<div class="ocr-text">';
        if (!ocr.lines.length) {
            html += '<span class="hint" style="margin:0">（未识别到文字，可尝试重新框选识别区域）</span>';
        }
        ocr.lines.forEach(function (l, i) {
            html += '<div class="ocr-text-line' + (i === hitLine ? ' ocr-line-hit' : '') + '">' + ghostEsc(l) + '</div>';
        });
        html += '</div>';
        ocrShow(html, ocr.watchOn ? '换题后自动刷新' : '');
    }

    function ocrCopy() {
        var answer = ocr.answer || (ocr.hits['1'] && ocr.hits['1'].answer) || '';
        if (!answer) {
            toast('还没有可复制的答案，请先识别一次', true);
            return;
        }
        bridge.call('clip.text', { text: answer }).then(function () {
            toast('已复制答案：' + answer);
        }).catch(function (e) {
            toast((e && e.message) || '复制失败，请手动选中答案', true);
        });
    }

    function ocrSearchWeb() {
        if (!ocr.searchText) {
            toast('还没有识别结果，请先识别一次', true);
            return;
        }
        var q = ocr.searchText.slice(0, 60);
        bridge.call('shell.open', { target: 'https://www.baidu.com/s?wd=' + encodeURIComponent(q) }).catch(function (e) {
            toast((e && e.message) || '打不开浏览器', true);
        });
    }

    // ---------- 框选识别区域 ----------

    function ocrCalibrate() {
        if (!bridge.live) {
            toast('预览模式跑不了框选，请在工具箱里打开', true);
            return;
        }
        if (ocr.watchOn || ocr.busy || ocr.calibrating || ocr.stopping) {
            toast('请先停止识别，再调整识别区域', true);
            return;
        }
        var args = ['-OutFile', ocrAbs(OCR_REGION)];
        if (ocr.cfg.proc) { args.push('-ProcName', ocr.cfg.proc); }
        ocr.calibrating = true;
        ocrPaintBtns();
        ocrStatus('请在屏幕上拖框选择答题区域（按 Esc 取消）…', '');
        ocrShowTip('整个屏幕会变暗：按住鼠标左键把题目与选项框住，松开即完成；按 Esc 取消。');
        bridgeCall('fs.delete', { path: OCR_REGION }).then(function () {
            // 框选脚本要拖框，必须用 STA 线程启动
            return bridge.call('ps.spawn', { script: OCR_REGION_PS1, args: args, sta: true });
        }).then(function () {
            ocrPollRegion(0);
        }).catch(function (e) {
            ocr.calibrating = false;
            ocrPaintBtns();
            ocrStatus('框选没跑起来：' + ((e && e.message) || '脚本报错'), 'err');
        });
    }

    function ocrPollRegion(tries) {
        if (tries > 500) {
            ocr.calibrating = false;
            ocrPaintBtns();
            ocrStatus('框选已超时结束（若每次都这样，多半是安全软件拦了框选脚本，见 README）', 'err');
            return;
        }
        bridge.call('fs.read', { path: OCR_REGION }).then(function (text) {
            var s = String(text || '');
            if (!s) {
                setTimeout(function () { ocrPollRegion(tries + 1); }, 300);
                return;
            }
            var lines = s.split(/\r?\n/);
            for (var i = 0; i < lines.length; i++) {
                var p = lines[i].split('\t');
                if (p[0] === 'CANCEL') {
                    ocr.calibrating = false;
                    ocrPaintBtns();
                    ocrStatus(ocrStatusInfo('已取消框选'), '');
                    return;
                }
                if (p[0] === 'REL') {
                    if (p.length < 5) { break; }
                    if (Number(p[1]) < 0) {
                        ocr.calibrating = false;
                        ocrPaintBtns();
                        ocrStatus('未找到游戏窗口，无法换算相对区域，请打开游戏后重新框选', 'err');
                        return;
                    }
                    ocr.cfg.rx = Number(p[1]);
                    ocr.cfg.ry = Number(p[2]);
                    ocr.cfg.rw = Number(p[3]);
                    ocr.cfg.rh = Number(p[4]);
                    ocr.calibrating = false;
                    ocrPaintBtns();
                    ocrSaveCfg().then(function () {
                        ocrPaintRegion();
                        ocrStatus(ocrStatusInfo('自定义区域已保存（' + ocr.cfg.rw + '×' + ocr.cfg.rh + '）'), 'ok');
                    });
                    return;
                }
            }
            ocr.calibrating = false;
            ocrPaintBtns();
            ocrStatus('框选结果无效，请重试', 'err');
        }).catch(function () {
            setTimeout(function () { ocrPollRegion(tries + 1); }, 300);
        });
    }

    function ocrResetRegion() {
        if (ocr.watchOn || ocr.busy || ocr.calibrating) { return; }
        ocr.cfg.rx = -1;
        ocr.cfg.ry = -1;
        ocr.cfg.rw = 0;
        ocr.cfg.rh = 0;
        ocrSaveCfg().then(function () {
            ocrPaintRegion();
            ocrStatus(ocrStatusInfo('已恢复自动区域'), 'ok');
        });
    }

    // ---------- 环境自检 ----------

    function ocrEnvSet(text, cls) {
        var el = $('ocrEnv');
        el.textContent = text;
        el.className = 'hint ocr-env' + (cls ? ' ' + cls : '');
    }

    function ocrToday() {
        var d = new Date();
        return String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate());
    }

    // env_ok.txt 存 yyyyMMdd：7 天内通过过就不重复跑自检
    function ocrEnvFresh(text) {
        var s = String(text || '').trim();
        if (!/^\d{8}$/.test(s)) { return false; }
        var y = Number(s.slice(0, 4)), m = Number(s.slice(4, 6)), d = Number(s.slice(6, 8));
        var dt = new Date(y, m - 1, d);
        if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) { return false; }
        var diff = Date.now() - dt.getTime();
        return diff >= 0 && diff < 7 * 24 * 3600 * 1000;
    }

    function ocrEnvCheck(force) {
        if (!bridge.live) {
            ocrEnvSet('环境自检只在工具箱里可用', '');
            return;
        }
        if (ocr.envBusy) { return; }
        if (!force) {
            bridge.call('fs.read', { path: OCR_ENV_OK }).then(function (text) {
                if (ocrEnvFresh(text)) {
                    ocrEnvSet('环境检查通过', '');
                } else {
                    ocrEnvRun();
                }
            }).catch(ocrEnvRun);
            return;
        }
        ocrEnvRun();
    }

    function ocrEnvRun() {
        if (ocr.envBusy) { return; }
        ocr.envBusy = true;
        ocrEnvSet('环境检查中…', '');
        bridgeCall('fs.delete', { path: OCR_ENV_OUT }).then(function () {
            // 自检已内置在壳里（task.run env），不拉起 powershell；老壳不认识这个任务时回退 ps1
            return bridge.call('task.run', { task: 'env', root: ocr.root, out: ocrAbs(OCR_ENV_OUT) })
                .catch(function () {
                    return bridge.call('ps.run', {
                        script: OCR_ENV_PS1,
                        args: ['-OutFile', ocrAbs(OCR_ENV_OUT)],
                        timeoutMs: 15000
                    });
                });
        }).then(function () {
            return bridge.call('fs.read', { path: OCR_ENV_OUT });
        }).then(function (text) {
            ocr.envBusy = false;
            var m = {};
            String(text || '').split(/\r?\n/).forEach(function (line) {
                var p = line.split('\t');
                if (p.length >= 3 && p[0] === 'META') { m[p[1]] = p.slice(2).join('\t'); }
            });
            ocrEnvApply(m);
        }).catch(function () {
            ocr.envBusy = false;
            ocrEnvSet('环境检查超时或失败（点这里重查；反复失败多为安全软件拦了工具箱的后台任务，见 README）', 'err');
        });
    }

    function ocrEnvApply(m) {
        var problems = [];
        if (m.files && m.files !== 'ok') {
            problems.push('缺少文件：' + m.files.split('|').join('、'));
        }
        if (m.ocr && m.ocr !== '1') {
            problems.push('系统缺少中文 OCR 语言包（设置 → 时间和语言 → 语言 → 中文(简体) → 语言选项 → 光学字符识别）');
        }
        if (m.psver) {
            var maj = parseInt(String(m.psver).split('.')[0], 10);
            if (!isNaN(maj) && maj < 5) {
                problems.push('Windows PowerShell 版本过低（当前 ' + m.psver + '，需要 5.1）');
            }
        }
        if (!problems.length) {
            ocrEnvSet('环境检查通过', '');
            writeFile(OCR_ENV_OK, ocrToday());
            return;
        }
        ocrEnvSet('环境有问题（点这里重查）：' + problems.join('；'), 'err');
        bridgeCall('fs.delete', { path: OCR_ENV_OK });
    }

    // ---------- 题库：搜索 / 编辑 / 导入 ----------

    function ocrFindRun() {
        var key = String($('ocrFind').value || '').trim();
        var box = $('ocrFindList');
        if (!key) {
            box.hidden = true;
            box.innerHTML = '';
            return;
        }
        var low = key.toLowerCase();
        var rows = ocrTikuPairs().filter(function (it) {
            return it.q.toLowerCase().indexOf(low) >= 0;
        });
        var shown = rows.slice(0, 50);
        if (!shown.length) {
            box.innerHTML = '<div class="ocr-find-empty">题库里没有匹配「' + ghostEsc(key) + '」的题目，换几个字试试。</div>';
            box.hidden = false;
            return;
        }
        var html = '';
        shown.forEach(function (it, i) {
            html += '<button type="button" class="ocr-find-item" data-idx="' + i + '">' +
                '<span class="ocr-find-q">' + ghostEsc(it.q) + '</span><b>' + ghostEsc(it.a || '（无答案）') + '</b></button>';
        });
        if (rows.length > shown.length) {
            html += '<div class="ocr-find-empty">只显示前 50 条，请补充更精确的关键词。</div>';
        }
        box.innerHTML = html;
        box.hidden = false;
        Array.prototype.forEach.call(box.querySelectorAll('.ocr-find-item'), function (btn, i) {
            btn.addEventListener('click', function () { ocrFindPick(shown[i]); });
        });
    }

    // 点搜索结果直接复制答案，与「复制答案」按钮同一条路
    function ocrFindPick(it) {
        if (!it.a) {
            toast('这条没有答案，可点「编辑题库」补上', true);
            return;
        }
        ocr.answer = it.a;
        bridge.call('clip.text', { text: it.a }).then(function () {
            toast('已复制：' + it.a);
        }).catch(function (e) {
            toast((e && e.message) || '复制失败', true);
        });
    }

    function ocrTikuEditOpen() {
        if (!bridge.live) {
            toast('预览模式改不了题库，请在工具箱里打开', true);
            return;
        }
        var template = '# 答题题库：每行一条，格式为 题目|答案 ；以 # 开头的行是注释\r\n' +
            '# 识别按相似度模糊匹配，允许个别错别字；匹配不到时可点「网页搜索」\r\n' +
            '# 示例（换成自己的题目后删除示例）：\r\n' +
            '下列哪位不是唐朝的诗人？|C. 王安石\r\n';
        bridge.call('fs.read', { path: OCR_TIKU }).then(function (text) {
            var s = (text === null || text === undefined) ? template : String(text);
            if (!s.trim()) { s = template; }
            $('ocrTikuText').value = s;
            $('ocrTikuDlg').hidden = false;
        }).catch(function () {
            $('ocrTikuText').value = template;
            $('ocrTikuDlg').hidden = false;
        });
    }

    function ocrTikuSave() {
        writeFile(OCR_TIKU, $('ocrTikuText').value).then(function () {
            $('ocrTikuDlg').hidden = true;
            return ocrLoadTiku();
        }).then(function () {
            ocrStatusIdle();
            toast('题库已保存，共 ' + ocrTikuPairs().length + ' 条');
        }).catch(function (e) {
            toast((e && e.message) || '题库保存失败', true);
        });
    }

    // 导入的题库可能是 UTF-8，也可能是记事本存的 GBK：先按 UTF-8 严格解码，不行再退 GBK
    function ocrReadFileSmart(file) {
        return new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onerror = function () { reject(new Error('读取所选文件失败')); };
            reader.onload = function () {
                var text = '';
                try {
                    text = new TextDecoder('utf-8', { fatal: true }).decode(reader.result);
                } catch (e) {
                    try {
                        text = new TextDecoder('gbk').decode(reader.result);
                    } catch (e2) {
                        text = new TextDecoder('utf-8').decode(reader.result);
                    }
                }
                if (text.charCodeAt(0) === 0xFEFF) { text = text.slice(1); }
                resolve(text);
            };
            reader.readAsArrayBuffer(file);
        });
    }

    function ocrTikuImportFile() {
        var input = $('ocrTikuFile');
        var file = input.files && input.files[0];
        input.value = '';
        if (!file) { return; }
        ocrReadFileSmart(file).then(function (text) {
            if (!String(text).trim()) {
                toast('所选文件没有内容', true);
                return null;
            }
            return writeFile(OCR_TIKU, text).then(function () {
                return ocrLoadTiku();
            }).then(function () {
                ocrStatusIdle();
                toast('题库已导入，共 ' + ocrTikuPairs().length + ' 条');
            });
        }).catch(function (e) {
            toast((e && e.message) || '导入失败', true);
        });
    }

    function initOcr() {
        $('btnOcrRun').addEventListener('click', ocrRunOnce);
        $('btnOcrWatch').addEventListener('click', ocrWatchToggle);
        $('btnOcrCopy').addEventListener('click', ocrCopy);
        $('btnOcrSearch').addEventListener('click', ocrSearchWeb);
        $('btnOcrCal').addEventListener('click', ocrCalibrate);
        $('btnOcrRegionAuto').addEventListener('click', ocrResetRegion);
        ['ocrOvAlpha', 'ocrOvBg', 'ocrOvFg', 'ocrOvFont', 'ocrOvRound', 'ocrOvSub'].forEach(function (id) {
            $(id).addEventListener('change', ocrOvSave);
        });
        $('btnOcrTikuReload').addEventListener('click', function () {
            ocrLoadTiku().then(function () {
                ocrStatusIdle();
                toast('题库已重新载入，共 ' + ocrTikuPairs().length + ' 条');
            });
        });
        $('btnOcrTikuEdit').addEventListener('click', ocrTikuEditOpen);
        $('btnOcrTikuImport').addEventListener('click', function () { $('ocrTikuFile').click(); });
        $('ocrTikuFile').addEventListener('change', ocrTikuImportFile);
        $('btnOcrTikuCancel').addEventListener('click', function () { $('ocrTikuDlg').hidden = true; });
        $('btnOcrTikuSave').addEventListener('click', ocrTikuSave);
        $('ocrEnv').addEventListener('click', function () { ocrEnvCheck(true); });

        var findTimer = 0;
        $('ocrFind').addEventListener('input', function () {
            clearTimeout(findTimer);
            findTimer = setTimeout(ocrFindRun, 250);
        });
        // 回车立即搜，不用等 250ms 防抖
        $('ocrFind').addEventListener('keydown', function (e) {
            if (e.key !== 'Enter') { return; }
            e.preventDefault();
            clearTimeout(findTimer);
            ocrFindRun();
        });
        $('btnOcrFindClear').addEventListener('click', function () {
            clearTimeout(findTimer);
            $('ocrFind').value = '';
            ocrFindRun();
        });

        ocrPaintBtns();
        ocrPaintRegion();
        ocrStatus('题库载入中…', '');
        ocrLoadCfg();
        ocrOvLoad();
        ocrLoadTiku().then(ocrStatusIdle);
        ocrEnvCheck(false);

        if (bridge.live) {
            bridge.call('app.info').then(function (info) {
                ocr.root = (info && info.root) || '';
            }).catch(function () { });
        }
    }

    // 冒烟/探针用：直接喂一段结果文本（与 ocr_answer.ps1 的输出同格式），不启动任何脚本，
    // 正式界面不会用到；不能写配置也不能拉进程，只能重画一次结果。
    window.__ocrProbe = function (text) {
        ocr.watchOn = false;
        ocr.busy = false;
        ocr.calibrating = false;
        ocrApply(String(text || ''));
        return true;
    };

    // ---------------- 状态栏时钟 ----------------

    // 右下角一直走表：日期 + 星期 + 12 小时制时间（上午 / 下午），每秒走一次
    var clockTimer = 0;
    var WEEK_CN = '日一二三四五六';

    function clockPaint() {
        var el = $('clock');
        if (!el) { return; }
        var d = new Date();
        var h24 = d.getHours();
        var h12 = h24 % 12;
        if (h12 === 0) { h12 = 12; }
        el.textContent = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
            ' 周' + WEEK_CN.charAt(d.getDay()) + ' ' + (h24 < 12 ? '上午' : '下午') + ' ' +
            pad2(h12) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    }

    // 对齐到整秒再排下一次，开久了也不会越走越偏
    function clockTick() {
        clockPaint();
        clockTimer = setTimeout(clockTick, 1000 - (Date.now() % 1000));
    }

    function initClock() {
        clearTimeout(clockTimer);
        clockTick();
    }

    // ---------------- 启动 ----------------

    // 各模块初始化互相独立：某个模块抛错不该让后面的模块（含桥接取版本）一起停摆。
    // 错误收集到 window.__bootErrors，冒烟脚本会把它当断言，真出问题时也直接写进状态栏。
    var bootErrors = [];

    function bootStep(name, fn) {
        try {
            fn();
        } catch (e) {
            var msg = name + ': ' + (e && e.message ? e.message : String(e));
            bootErrors.push(msg);
            if (window.console && console.error) { console.error(msg, e); }
        }
    }

    function boot() {
        bootErrors = [];
        bootStep('clock', initClock);
        bootStep('theme', initTheme);
        bootStep('look', initLook);
        bootStep('share', initShare);
        bootStep('window', initWindow);
        bootStep('tabs', initTabs);
        bootStep('attr', initAttr);
        bootStep('xiu', initXiu);
        bootStep('pet', initPet);
        bootStep('gem', initGem);
        bootStep('rate', initRate);
        bootStep('news', initNews);
        bootStep('shenqi', initShenqi);
        bootStep('ghost', initGhost);
        bootStep('ocr', initOcr);
        bootStep('remind', initRemind);
        bootStep('update', initUpdate);
        window.__bootErrors = bootErrors;
        if (bootErrors.length) {
            setStatus('初始化异常：' + bootErrors[0]);
        }

        if (bridge.live) {
            bridge.call('app.info').then(function (info) {
                $('verChip').textContent = 'v' + info.version;
                updUseInfo(info);
                setStatus('就绪');
            }).catch(function (err) {
                setStatus('桥接异常：' + err.message);
            });
        } else {
            setStatus('浏览器预览：计算可用，文件与脚本命令不可用');
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
