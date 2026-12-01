// Smoke checks for the pilot page. Runs inside the page: tools\ui-smoke.ps1 passes this file to the
// shell's --eval switch and fails the run when any check below reports FAIL.
//
// Expected numbers come from the HTA formulas, which this page ports verbatim:
//   attr     coeffs human 0.67/1.5/5, immortal 0.57/1.6/4.5, demon 0.77/1.4/6
//            weapon: damage = hit/3 + base + str*c.dmg, spirit = base/4 + str*.4+mag*.7+end*.2+con*.3
//            equip:  defense = base + end*c.def
//            hp = con*c.hp, speed = con*.1 + end*.1 + str*.1 + agi*.7
//   gem      need = 2^(lv-1), cumulative = 2^lv - 1
//   spirit   mergeFee(n) = mergeFee(n-1)*2 + n for n = 2..lv, mergeFeeSum adds those up
//   rate     GOLD_UNIT = 1000 (gold = yuan per 10 million coins)
//   xiu      expForLv(lv) = (lv*lv + 3*lv + 11) * 10
//            need = tgtExp - curExp + sum(expForLv(curLv+1..tgtLv))
//            times = ceil(need/10), coinN = times * 3 / 2, coinF = times * 4.5 / 3.5, materials = times*5
//            pet: baiHuan = ceil(need/760), guo = ceil(need/150)
//            jiu: total = need*2, count = ceil(need/(quality*0.5)), coin = total*price/10000
//
// Every check goes through the real click handlers, so it also covers the wiring between the page
// and the shell (version chip and host line are filled from the app.info round trip).
(function () {
    'use strict';
    var out = { checks: [], notes: [] };
    // 页面脚本抛异常时 ExecuteScriptAsync 只会回一个 null，整份报告都丢了：兜一层，把错误当 FAIL 报回来
    try {

    function check(name, actual, expected) {
        var ok = String(actual) === String(expected);
        out.checks.push((ok ? 'PASS ' : 'FAIL ') + name + '=' + actual + (ok ? '' : ' (want ' + expected + ')'));
    }

    function rows() { return document.querySelectorAll('#gemTable tbody tr'); }
    function cells(tr) { return Array.prototype.map.call(tr.cells, function (td) { return td.textContent.trim(); }); }
    function kindTo(v) {
        var k = document.getElementById('gemKind');
        k.value = v;
        k.dispatchEvent(new Event('change'));
    }
    function calcGem(price) {
        document.getElementById('gemPrice').value = String(price);
        document.getElementById('btnGemCalc').click();
    }

    // ---- 启动：每个模块的初始化异常都会记在这里（有错时后续断言基本都会跟着红）----
    check('boot.errors', (window.__bootErrors || ['missing']).join(' | '), '');

    // ---- app.info round trip ----
    // Only the shape is checked: the version comes from CHANGELOG.md and moves with every release.
    check('bridge.version', /^v\d+\.\d+\.\d+$/.test(document.getElementById('verChip').textContent), true);
    // 状态栏右下角是时钟：日期 + 星期 + 12 小时制（上午 / 下午），不再是壳信息
    check('status.clock', /^\d{4}-\d{2}-\d{2} 周[日一二三四五六] (上午|下午) \d{2}:\d{2}:\d{2}$/
        .test(document.getElementById('clock').textContent), true);

    // ---- 属性换算 ----
    function attrIds() {
        return ['attrDmg', 'attrHit', 'attrDef', 'attrStr', 'attrMag', 'attrCon', 'attrEnd', 'attrAgi'];
    }
    function attrSet(values) {
        attrIds().forEach(function (id) {
            document.getElementById(id).value = values[id] === undefined ? '' : String(values[id]);
        });
    }
    function attrPick(id, value) {
        var el = document.getElementById(id);
        el.value = value;
        el.dispatchEvent(new Event('change'));
    }
    function attrStats() {
        return Array.prototype.map.call(document.querySelectorAll('#attrStats .stat-value'), function (e) {
            return e.textContent;
        });
    }
    function attrHistoryRows() { return document.querySelectorAll('#attrTable tbody tr'); }

    // 必填校验：命中空着应该只弹提示，不落历史
    attrPick('attrKind', 'weapon');
    attrSet({ attrDmg: 100 });
    document.getElementById('btnAttrCalc').click();
    check('attr.missingHitToast', document.getElementById('toast').hidden, false);
    check('attr.missingHitNoRow', attrHistoryRows().length, 0);
    document.getElementById('toast').hidden = true;   // 不让提示条进截图

    // 仙族武器：伤害 122.37 / 法伤 29.00 / 防御 0.00 / 气血 0.00 / 速度 1.00
    attrPick('attrRace', 'immortal');
    attrSet({ attrDmg: 100, attrHit: 50, attrStr: 10 });
    document.getElementById('btnAttrCalc').click();
    var ws = attrStats();
    check('attr.weapon.damage', ws[0], '122.37');
    check('attr.weapon.spirit', ws[1], '29.00');
    check('attr.weapon.defense', ws[2], '0.00');
    check('attr.weapon.hp', ws[3], '0.00');
    check('attr.weapon.speed', ws[4], '1.00');
    check('attr.history.rows1', attrHistoryRows().length, 1);
    check('attr.weapon.desc', /武器 仙族 伤害:100 命中:50 力:10/.test(document.getElementById('attrResultNote').textContent), true);

    // 人族装备：伤害 13.40 / 法伤 11.00 / 防御 50.00 / 气血 50.00 / 速度 3.00
    attrPick('attrKind', 'equip');
    attrPick('attrRace', 'human');
    attrSet({ attrDef: 50, attrStr: 20, attrCon: 10 });
    document.getElementById('btnAttrCalc').click();
    var es = attrStats();
    check('attr.equip.damage', es[0], '13.40');
    check('attr.equip.spirit', es[1], '11.00');
    check('attr.equip.defense', es[2], '50.00');
    check('attr.equip.hp', es[3], '50.00');
    check('attr.equip.speed', es[4], '3.00');
    check('attr.history.rows2', attrHistoryRows().length, 2);

    // 删掉最新一条
    attrHistoryRows()[0].querySelector('button[data-idx]').click();
    check('attr.history.afterDelete', attrHistoryRows().length, 1);

    // ---- 修炼消耗 ----
    function xiuSet(values) {
        ['xiuCurLv', 'xiuCurExp', 'xiuTgtLv', 'xiuTgtExp', 'xiuJiuPrice', 'xiuJiuQuality', 'xiuGuoPrice']
            .forEach(function (id) {
                document.getElementById(id).value = values[id] === undefined ? '' : String(values[id]);
            });
    }
    function xiuTypeTo(v) {
        var el = document.getElementById('xiuType');
        el.value = v;
        el.dispatchEvent(new Event('change'));
    }
    function xiuCalc() { document.getElementById('btnXiuCalc').click(); }
    function xiuStats() {
        return Array.prototype.map.call(document.querySelectorAll('#xiuStats .stat-value'), function (e) {
            return e.textContent;
        });
    }

    // 必填校验：等级空着只弹提示，不出结果
    xiuTypeTo('attack');
    xiuSet({});
    xiuCalc();
    check('xiu.missingLvToast', document.getElementById('toast').hidden, false);
    check('xiu.missingLvNoCard', document.getElementById('xiuResultCard').hidden, true);
    document.getElementById('toast').hidden = true;

    // 攻击修炼 0 → 10：需 6600 点、660 次，正常 1980 万 / 免资材 2970 万，帮贡 1500
    xiuSet({ xiuCurLv: 0, xiuTgtLv: 10 });
    xiuCalc();
    var xs = xiuStats();
    check('xiu.attack.need', xs[0], '6,600 点');
    check('xiu.attack.times', xs[1], '660 次');
    check('xiu.attack.coinN', xs[2], '1,980 万');
    check('xiu.attack.coinF', xs[3], '2,970 万');
    check('xiu.attack.contrib', xs[4], '1,500 点');
    check('xiu.attack.jiuHidden', document.getElementById('xiuJiu').hidden, true);

    // 九转金丹：品质 100、每品质 2 万 → 132 颗 / 13200 品质 / 2.6 万
    xiuSet({ xiuCurLv: 0, xiuTgtLv: 10, xiuJiuPrice: 2, xiuJiuQuality: 100 });
    xiuCalc();
    check('xiu.jiu.shown', document.getElementById('xiuJiu').hidden, false);
    check('xiu.jiu.text', document.getElementById('xiuJiu').textContent,
        '九转金丹：13,200 品质（132 颗 × 100 品），约 2.6 万梦幻币');
    document.getElementById('toast').hidden = true;

    // 目标等级低于当前等级要拦住
    xiuSet({ xiuCurLv: 10, xiuTgtLv: 5 });
    xiuCalc();
    check('xiu.tgtBelowToast', document.getElementById('toast').hidden, false);
    document.getElementById('toast').hidden = true;

    // 当前经验已经够升 1 级（150 点）也要拦住
    xiuSet({ xiuCurLv: 0, xiuCurExp: 150, xiuTgtLv: 10 });
    xiuCalc();
    check('xiu.curExpOverToast', document.getElementById('toast').hidden, false);
    document.getElementById('toast').hidden = true;

    // 召唤兽修炼 0 → 10：9 个百环、44 颗修炼果，单价 2 万 → 88 万
    xiuTypeTo('pet');
    xiuSet({ xiuCurLv: 0, xiuTgtLv: 10, xiuGuoPrice: 2 });
    xiuCalc();
    var ps = xiuStats();
    check('xiu.pet.baiHuan', ps[1], '9 次');
    check('xiu.pet.guo', ps[2], '44 个');
    check('xiu.pet.guoCoin', ps[3], '88 万');
    check('xiu.pet.guoShown', document.getElementById('fieldGuo').hidden, false);
    check('xiu.pet.jiuHidden', document.getElementById('fieldJiuPrice').hidden, true);

    // 同等级同经验：还需 0，次数 0
    xiuTypeTo('attack');
    xiuSet({ xiuCurLv: 10, xiuTgtLv: 10 });
    xiuCalc();
    var zs = xiuStats();
    check('xiu.zero.need', zs[0], '0 点');
    check('xiu.zero.times', zs[1], '0 次');

    // ---- 宠环任务（计数 + 成本）----
    // 撤销/清零用 window.confirm，自动化里会卡住，先换成一律确认
    var origConfirm = window.confirm;
    window.confirm = function () { return true; };

    function petCharTo(i) {
        document.querySelector('#petChars .seg-btn[data-char="' + i + '"]').click();
    }
    function petTaskCard(task) {
        return document.querySelector('#petTasks .pet-task[data-task="' + task + '"]');
    }
    function petCount(task) { return petTaskCard(task).querySelector('.pet-count').textContent; }
    function petAdd(task) { petTaskCard(task).querySelector('[data-act="add"]').click(); }
    function petSub(task) { petTaskCard(task).querySelector('[data-act="sub"]').click(); }
    function petStatsValues() {
        return Array.prototype.map.call(document.querySelectorAll('#petStats .stat-value'), function (e) {
            return e.textContent;
        });
    }
    function petModeTo(v) {
        var el = document.getElementById('petCostMode');
        el.value = v;
        el.dispatchEvent(new Event('change'));
    }
    function petCostTo(v) {
        document.getElementById('petCostInput').value = v;
        document.getElementById('petCostOk').click();
    }

    // 上次跑可能剩了数据，先把 5 个号全清干净
    for (var pi = 0; pi < 5; pi++) {
        petCharTo(pi);
        document.getElementById('btnPetReset').click();
    }
    petCharTo(0);
    check('pet.cards', document.querySelectorAll('#petTasks .pet-task').length, 13);
    check('pet.charBtns', document.querySelectorAll('#petChars .seg-btn').length, 5);
    check('pet.start.count', petCount(0), '0');
    // 卡片按种类归组显示（PET_ORDER），历史文件里的任务下标不受影响
    var petNames = Array.prototype.map.call(
        document.querySelectorAll('#petTasks .pet-task .pet-task-name'),
        function (e) { return e.textContent; }).join(',');
    check('pet.order', petNames, '找人,花,乐器,烹饪,三级药,1 级家具,2 级家具,60 级装备,70 级装备,80 级装备,' +
        '指定变异召唤兽,非指定变异召唤兽,上交非变异召唤兽');

    // 不记成本：点 + 直接计数
    petModeTo('0');
    petAdd(0); petAdd(0); petAdd(0);
    check('pet.nocost.count', petCount(0), '3');

    // 记成本：点 + 先弹框，填 2.5 万
    petModeTo('1');
    petAdd(5);
    check('pet.dlg.shown', document.getElementById('petCostDlg').hidden, false);
    petCostTo('2.5');
    check('pet.dlg.closed', document.getElementById('petCostDlg').hidden, true);
    check('pet.cost.count', petCount(5), '1');
    check('pet.stats.count', petStatsValues()[0], '4 次');
    check('pet.stats.cost', petStatsValues()[1], '2.5 万');

    // 撤销：没勾「显示撤销」时 - 是隐藏的，撤销要把成本一起扣回
    check('pet.sub.hidden', petTaskCard(5).querySelector('[data-act="sub"]').hidden, true);
    var undoOn = document.getElementById('petUndoOn');
    undoOn.checked = true;
    undoOn.dispatchEvent(new Event('change'));
    check('pet.sub.shown', petTaskCard(5).querySelector('[data-act="sub"]').hidden, false);
    petSub(5);
    check('pet.undo.count', petCount(5), '0');
    check('pet.undo.cost', petStatsValues()[1], '0 万');

    // 2号 记两笔（1.5 万 + 空成本），合计要跨号累加
    petCharTo(1);
    petAdd(2);
    petCostTo('1.5');
    petAdd(11);
    petCostTo('');
    var st2 = petStatsValues();
    check('pet.cur.count', st2[0], '2 次');
    check('pet.cur.cost', st2[1], '1.5 万');
    check('pet.all.count', st2[2], '5 次');
    check('pet.all.cost', st2[3], '1.5 万');

    // 切回 1 号，数据还在；清零只动当前号
    petCharTo(0);
    check('pet.back.count', petStatsValues()[0], '3 次');
    document.getElementById('btnPetReset').click();
    check('pet.reset.cur', petStatsValues()[0], '0 次');
    petCharTo(1);
    check('pet.reset.other', petStatsValues()[0], '2 次');

    // 收尾：全部清零，别把测试数据留在 pets_counts.txt
    for (var pj = 0; pj < 5; pj++) {
        petCharTo(pj);
        document.getElementById('btnPetReset').click();
    }
    petCharTo(0);
    // 五号都清空后，今天不应该再挂着历史行
    check('pet.cal.cleared', document.querySelector('#petCal .pet-day.today').classList.contains('has'), false);
    window.confirm = origConfirm;

    // ---- 宝石（单价 8.5）----
    kindTo('0');
    calcGem(8.5);
    check('gem.rows', rows().length, 15);
    check('gem.cardShown', document.getElementById('gemResultCard').hidden, false);
    var c = cells(rows()[14]);
    check('gem.lv15.need', c[1], '16384');
    check('gem.lv15.cum', c[2], '32767');
    check('gem.lv15.cost', c[3], '139,264.00');
    check('gem.lv15.total', c[4], '278,519.50');

    // ---- 多选合计：15 级 ×2 ----
    document.getElementById('btnGemPick').click();
    var td = document.querySelector('#gemTable td.cost[data-lv="15"]');
    if (!td) { out.checks.push('FAIL pick.noCell'); }
    else {
        td.click();
        var qty = td.querySelector('.qty');
        if (!qty) { out.checks.push('FAIL pick.noQty'); }
        else {
            qty.value = '2';
            document.getElementById('btnGemSum').click();
            var sum = document.getElementById('gemSum');
            check('sum.shown', sum.hidden, false);
            check('sum.multiples', /278,528\.00/.test(sum.textContent), true);
        }
    }
    document.getElementById('btnGemPick').click();

    // ---- 精魄灵石（多一列合成消耗）----
    kindTo('1');
    calcGem(8.5);
    check('spirit.rows', rows().length, 10);
    var s = cells(rows()[9]);
    check('spirit.lv10.need', s[1], '512');
    check('spirit.lv10.fee', s[3], '1,524');
    check('spirit.lv10.cost', s[4], '5,876.00');
    check('spirit.lv10.total', s[5], '11,689.50');

    // ---- 汇率：金价 100 元 / 1000 万 ----
    document.getElementById('rateGold').value = '100';
    document.getElementById('rateCoin').value = '5000';
    document.getElementById('btnRateCalc').click();
    var rateBox = document.getElementById('rateTable').tBodies[0];
    check('rate.rows.coinOnly', rateBox.rows.length, 3);
    check('rate.base', /1 元 = 10\.00 万梦幻币/.test(rateBox.textContent), true);
    check('rate.coin', /5,000\.00 万 ≈ 500\.00 元/.test(rateBox.textContent), true);

    document.getElementById('rateRmb').value = '100';
    document.getElementById('btnRateCalc').click();
    check('rate.rows.both', rateBox.rows.length, 4);
    check('rate.rmb', /100\.00 元 ≈ 1,000\.00 万梦幻币/.test(rateBox.textContent), true);

    // ---- 定时提醒 ----
    // 不点「测试气泡」（会真的调 PowerShell），只验证下拉选项数、启停与状态文字
    function optionCount(id) { return document.getElementById(id).options.length; }
    document.querySelector('.tab[data-pane="remind"]').click();
    check('remind.hours', optionCount('remindHour'), 25);
    check('remind.minutes', optionCount('remindMinute'), 60);
    check('remind.seconds', optionCount('remindSecond'), 60);
    check('remind.defaultHour', document.getElementById('remindHour').value, '-1');
    check('remind.status.init', document.getElementById('remindStatus').textContent, '未启动');

    // 选两小时后的整点，测试过程中不会真的到点
    var remindHourSel = document.getElementById('remindHour');
    remindHourSel.value = String((new Date().getHours() + 2) % 24);
    remindHourSel.dispatchEvent(new Event('change'));
    document.getElementById('btnRemindStart').click();
    var remindText = document.getElementById('remindStatus').textContent;
    check('remind.status.running', /运行中/.test(remindText), true);
    check('remind.status.next', /下次提醒 \d\d:\d\d:\d\d（还剩 \d+ 时 \d+ 分 \d+ 秒）/.test(remindText), true);
    check('remind.start.disabled', document.getElementById('btnRemindStart').disabled, true);
    check('remind.stop.enabled', document.getElementById('btnRemindStop').disabled, false);
    document.getElementById('btnRemindStop').click();
    check('remind.status.stopped', document.getElementById('remindStatus').textContent, '已停止');
    check('remind.start.back', document.getElementById('btnRemindStart').disabled, false);
    check('remind.select.back', remindHourSel.disabled, false);

    // ---- 在线更新 ----
    // 不点「检查更新」：这条真会联网跑 PowerShell，冒烟测试只验证页面初始状态
    document.querySelector('.tab[data-pane="update"]').click();
    check('upd.status.version', /^当前版本 v\d+\.\d+\.\d+，还没检查更新。$/.test(document.getElementById('updStatus').textContent), true);
    check('upd.check.enabled', document.getElementById('btnUpdCheck').disabled, false);
    check('upd.auto.exists', !!document.getElementById('updAuto'), true);
    check('upd.auto.off', document.getElementById('updAuto').checked, false);
    check('upd.apply.hidden', document.getElementById('btnUpdApply').hidden, true);
    check('upd.link.hidden', document.getElementById('btnUpdLink').hidden, true);
    check('upd.notes.hidden', document.getElementById('updNotes').hidden, true);

    // ---- 留在属性换算页并摆好数据，-KeepOpen 时可以肉眼核对 ----
    document.querySelector('.tab[data-pane="attr"]').click();
    attrPick('attrKind', 'weapon');
    attrPick('attrRace', 'immortal');
    attrSet({ attrDmg: 132, attrHit: 96, attrStr: 12, attrMag: 8, attrCon: 6, attrEnd: 4, attrAgi: 14 });
    document.getElementById('btnAttrCalc').click();
    check('attr.final.damage', attrStats()[0], '170.84');
    check('attr.final.spirit', attrStats()[1], '46.00');
    check('attr.final.speed', attrStats()[4], '12.00');
    // 滚到结果卡片，-KeepOpen 时截图能同时看到输入与输出
    document.querySelector('.content').scrollTop = 250;

    // ---- 最后停在修炼消耗页，摆好数据方便截图核对 ----
    document.querySelector('.tab[data-pane="xiu"]').click();
    xiuTypeTo('attack');
    xiuSet({ xiuCurLv: 12, xiuCurExp: 40, xiuTgtLv: 20, xiuJiuPrice: 2.5, xiuJiuQuality: 120 });
    xiuCalc();
    check('xiu.final.need', xiuStats()[0], '27,000 点');
    check('xiu.final.coinN', xiuStats()[2], '8,100 万');
    check('xiu.final.jiu', /54,000 品质（450 颗 × 120 品），约 13.5 万梦幻币/.test(document.getElementById('xiuJiu').textContent), true);
    document.querySelector('.content').scrollTop = 240;

    // ---- 最后停在宠环页，摆几个数方便截图核对 ----
    document.querySelector('.tab[data-pane="pet"]').click();
    petModeTo('1');
    petCharTo(0);
    petAdd(0); petCostTo('0.5');
    petAdd(0); petCostTo('');
    petAdd(5); petCostTo('3');
    petAdd(11); petCostTo('12');
    check('pet.final.count', petStatsValues()[0], '4 次');
    check('pet.final.cost', petStatsValues()[1], '15.5 万');
    // 点「当前号成本」：明细按任务拆开弹窗（3 个任务 + 合计行）
    document.getElementById('petCostTile').click();
    check('pet.costDlg.shown', document.getElementById('petCostDetailDlg').hidden, false);
    check('pet.costDlg.title', document.getElementById('petCostDetailTitle').textContent, '成本详情 · 1号');
    check('pet.costDlg.rows', document.querySelectorAll('#petCostBody tbody tr').length, 4);
    check('pet.costDlg.total', /合计[\s\S]*15\.5 万/.test(document.getElementById('petCostBody').textContent), true);
    check('pet.costDlg.chars', document.querySelectorAll('#petCostBody .stat').length, 6);
    document.getElementById('btnPetCostClose').click();
    check('pet.costDlg.closed', document.getElementById('petCostDetailDlg').hidden, true);
    // 本轮状态条：今天开的一轮，第 1 天；日历上今天高亮可点
    check('pet.run.started', /^本轮 \d\d-\d\d 开始 · 第 1 天 · 合计 4 次 \/ 15\.5 万梦幻币$/.test(
        document.getElementById('petRunBar').textContent), true);
    var todayCell = document.querySelector('#petCal .pet-day.today');
    check('pet.cal.todayHas', !!todayCell && todayCell.classList.contains('has'), true);
    // 点开今天：标题合计 + 一个号一个回填按钮
    todayCell.click();
    check('pet.hist.open', document.getElementById('petHistDlg').hidden, false);
    check('pet.hist.title', /1 个号 · 4 次 · 15\.5 万梦幻币/.test(
        document.getElementById('petHistTitle').textContent), true);
    check('pet.hist.backfill', document.querySelectorAll('#petHistBody [data-backfill]').length, 1);
    check('pet.hist.detailRows', /找人[\s\S]*80 级装备/.test(document.getElementById('petHistBody').textContent), true);
    document.getElementById('btnPetHistClose').click();
    check('pet.hist.closed', document.getElementById('petHistDlg').hidden, true);
    // 导出：一天一行；导入非法文本要拒掉
    document.getElementById('btnPetExport').click();
    check('pet.io.exportOpen', document.getElementById('petIoDlg').hidden, false);
    check('pet.io.lines', document.getElementById('petIoText').value.trim().split(/\r?\n/).length, 1);
    document.getElementById('btnPetIoClose').click();
    document.getElementById('btnPetImport').click();
    document.getElementById('petIoText').value = 'bad line';
    document.getElementById('btnPetIoOk').click();
    check('pet.io.badRejected', /导入失败：第 1 行：/.test(document.getElementById('toast').textContent), true);
    document.getElementById('btnPetIoClose').click();
    document.getElementById('toast').hidden = true;
    document.querySelector('.content').scrollTop = 0;

    // ---- 维护公告 ----
    // 不点「立即刷新」：冒烟不碰官网；只验配置回填与状态初始态（配置由 ui-smoke.ps1 预置成 auto=0/min=10）
    document.querySelector('.tab[data-pane="news"]').click();
    check('news.auto.off', document.getElementById('newsAuto').checked, false);
    check('news.every', document.getElementById('newsEvery').value, '10');
    check('news.min.hidden', document.getElementById('newsMin').hidden, true);
    check('news.status.idle', document.getElementById('newsStatus').textContent, '点「立即刷新」查一次');
    check('news.link.hidden', document.getElementById('newsLink').hidden, true);
    check('news.hist.hidden', document.getElementById('newsHist').hidden, true);
    var newsEvery = document.getElementById('newsEvery');
    newsEvery.value = 'custom';
    newsEvery.dispatchEvent(new Event('change'));
    check('news.min.shown', document.getElementById('newsMin').hidden, false);
    check('news.min.value', document.getElementById('newsMin').value, '10');
    newsEvery.value = '10';
    newsEvery.dispatchEvent(new Event('change'));
    check('news.min.hideBack', document.getElementById('newsMin').hidden, true);

    // ---- 神器攻略 ----
    // 只验结构与分组；点条目会真的联网抓正文，冒烟不碰外网
    document.querySelector('.tab[data-pane="shenqi"]').click();
    var sqGroups = document.querySelectorAll('#sqLinks .sq-group');
    check('sq.groups', sqGroups.length, 4);
    check('sq.items', document.querySelectorAll('#sqLinks .sq-item').length, 50);
    check('sq.group0.head', sqGroups[0].querySelector('.sq-group-head').textContent.replace(/\s+/g, ''), '序章1篇');
    check('sq.group0.items', sqGroups[0].querySelectorAll('.sq-item').length, 1);
    check('sq.group1.items', sqGroups[1].querySelectorAll('.sq-item').length, 19);
    check('sq.group2.items', sqGroups[2].querySelectorAll('.sq-item').length, 15);
    check('sq.group3.items', sqGroups[3].querySelectorAll('.sq-item').length, 15);
    check('sq.item02', sqGroups[1].querySelectorAll('.sq-item')[1].textContent, '02 泪痕碗之念');
    // 模块右上角不再放「浏览器打开」：它只会指向上次看过的那篇，入口统一在弹窗底部
    check('sq.head.noBrowser', document.getElementById('btnSqBrowser'), null);
    check('sq.dlg.browser', !!document.getElementById('btnSqOpen'), true);
    check('sq.dlg.hidden', document.getElementById('sqDlg').hidden, true);

    // ---- OCR 答题 ----
    // 题库由 ui-smoke.ps1 从 tools\smoke_tiku.txt 预置成 2 条（另有一行注释）；沙箱里没有
    // app\ocr，所以不点「识别一次 / 实时识别」（那会真的去拉 PowerShell），结果渲染改用 __ocrProbe
    document.querySelector('.tab[data-pane="ocr"]').click();
    check('ocr.pane.active', document.getElementById('pane-ocr').classList.contains('is-active'), true);
    // 卡片顺序：识别 → 结果 → 题库 → 浮窗外观（结果卡还藏着，但仍在 DOM 里）
    var ocrCards = document.querySelectorAll('#pane-ocr > .card');
    check('ocr.order.cards', ocrCards.length, 4);
    check('ocr.order.tiku', ocrCards[2].querySelector('h2').textContent, '题库');
    check('ocr.order.look', ocrCards[3].querySelector('h2').textContent, '浮窗外观');
    check('ocr.tiku.count', document.getElementById('ocrTikuCount').textContent, '题库 2 条');
    check('ocr.status.idle', document.getElementById('ocrStatus').textContent, '题库 2 条');
    check('ocr.region.auto', document.getElementById('ocrRegion').textContent, '识别区域：游戏窗口中间（自动）');
    check('ocr.run.btn', document.getElementById('btnOcrRun').textContent, '识别一次');
    check('ocr.run.enabled', document.getElementById('btnOcrRun').disabled, false);
    check('ocr.watch.btn', document.getElementById('btnOcrWatch').textContent, '▶ 实时识别');
    check('ocr.watch.enabled', document.getElementById('btnOcrWatch').disabled, false);
    check('ocr.result.initHidden', document.getElementById('ocrResultCard').hidden, true);
    check('ocr.ov.alpha', document.getElementById('ocrOvAlpha').value, '0.92');
    check('ocr.ov.alpha.count', document.getElementById('ocrOvAlpha').options.length, 7);
    check('ocr.ov.bg', document.getElementById('ocrOvBg').value, '');
    check('ocr.ov.bg.count', document.getElementById('ocrOvBg').options.length, 6);
    check('ocr.ov.fg.count', document.getElementById('ocrOvFg').options.length, 6);
    check('ocr.ov.font.count', document.getElementById('ocrOvFont').options.length, 4);
    check('ocr.ov.round.count', document.getElementById('ocrOvRound').options.length, 2);
    check('ocr.ov.sub.count', document.getElementById('ocrOvSub').options.length, 2);
    check('ocr.env.line', /^环境/.test(document.getElementById('ocrEnv').textContent), true);
    check('ocr.find.hidden', document.getElementById('ocrFindList').hidden, true);

    // 没识别过就复制 / 搜索：只弹提示，不写剪贴板也不开浏览器
    document.getElementById('btnOcrCopy').click();
    check('ocr.copy.noAnswerToast', document.getElementById('toast').hidden, false);
    document.getElementById('toast').hidden = true;
    document.getElementById('btnOcrSearch').click();
    check('ocr.search.noResultToast', document.getElementById('toast').hidden, false);
    document.getElementById('toast').hidden = true;

    // 结果渲染：把一段与 ocr_answer.ps1 同格式的输出直接喂给页面（__ocrProbe 不拉进程、不写配置）
    window.__ocrProbe([
        'META\tstatus\tok',
        'META\ttiku\t2',
        'META\tlines\t2',
        'META\tms\t180',
        'META\tchanged\t1',
        'LINE\t0\t下列哪位不是唐朝的诗人？',
        'LINE\t1\tA. 李白 B. 杜甫 C. 王安石',
        'HIT\t1\t0.96\t0\t下列哪位不是唐朝的诗人？\tC. 王安石',
        'HIT\t2\t0.8\t0\t下列哪位不是唐朝的诗人？\tA. 李白',
        'EOF\t3'
    ].join('\r\n'));
    check('ocr.probe.shown', document.getElementById('ocrResultCard').hidden, false);
    check('ocr.probe.answer', document.querySelector('#ocrAnswer .ocr-answer-main').textContent, '建议答案：C. 王安石');
    check('ocr.probe.question', document.querySelector('#ocrAnswer .ocr-answer-q').textContent, '匹配题目：下列哪位不是唐朝的诗人？');
    check('ocr.probe.meta', document.querySelector('#ocrAnswer .ocr-answer-meta').textContent, '匹配度 96% ｜ 备选：A. 李白（80%）');
    check('ocr.probe.textHead', document.querySelector('#ocrAnswer .ocr-text-head').textContent, '识别原文（2 行，超出可滚动查看）');
    check('ocr.probe.textLines', document.querySelectorAll('#ocrAnswer .ocr-text-line').length, 2);
    check('ocr.probe.hitLine', document.querySelectorAll('#ocrAnswer .ocr-line-hit').length, 1);
    check('ocr.probe.status', document.getElementById('ocrStatus').textContent, '题库 2 条 · 识别 2 行 · 耗时 180 ms');
    check('ocr.probe.statusCls', /(^|\s)ok(\s|$)/.test(document.getElementById('ocrStatus').className), true);

    // 没开游戏时的分支：状态转黄（warn），答案卡保留上一次结果
    window.__ocrProbe('META\tstatus\tno_window\r\nEOF\t4');
    check('ocr.noWindow.status', /未找到游戏窗口（打开游戏后自动开始）$/.test(
        document.getElementById('ocrStatus').textContent), true);
    check('ocr.noWindow.warn', /(^|\s)warn(\s|$)/.test(document.getElementById('ocrStatus').className), true);

    // 题库搜索：回车立即搜（不用等 250ms 防抖），命中一条；点结果会动系统剪贴板，这里不点
    var ocrFind = document.getElementById('ocrFind');
    ocrFind.value = '长安';
    ocrFind.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    check('ocr.find.shown', document.getElementById('ocrFindList').hidden, false);
    check('ocr.find.items', document.querySelectorAll('#ocrFindList .ocr-find-item').length, 1);
    check('ocr.find.answer', document.querySelector('#ocrFindList .ocr-find-item b').textContent, '唐朝');
    ocrFind.value = '不存在的题目';
    ocrFind.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    check('ocr.find.empty', /题库里没有匹配/.test(document.getElementById('ocrFindList').textContent), true);

    // 题库搜索清空：结果区收起
    document.getElementById('btnOcrFindClear').click();
    check('ocr.find.cleared', document.getElementById('ocrFindList').hidden, true);

    // ---- 捉鬼定位 ----
    // 期望值来自 HTA 的 CalcGhost，本页逐条移植；断言覆盖每个分支（见 GHOST_MAPS 的 20 个场景）
    function ghostSet(mapId, x, y) {
        document.getElementById('ghostMap').value = mapId;
        document.getElementById('ghostX').value = x === null ? '' : String(x);
        document.getElementById('ghostY').value = y === null ? '' : String(y);
        document.getElementById('btnGhostCalc').click();
    }
    // 结果表两列 textContent 直接拼接没有空格，逐行取第二列才准
    function ghostCell(i) {
        var tr = document.querySelectorAll('#ghostResult tbody tr')[i];
        return tr ? tr.cells[1].textContent.replace(/\s+/g, ' ').trim() : 'missing';
    }
    function ghostLayers(cls) { return document.querySelectorAll('#ghostMapBox .' + cls).length; }

    document.querySelector('.tab[data-pane="ghost"]').click();
    check('ghost.maps', document.getElementById('ghostMap').options.length, 20);
    check('ghost.map.initHidden', document.getElementById('ghostMapBox').hidden, true);
    check('ghost.mon.idle', document.getElementById('ghostMonStatus').textContent, '未开启 · 自动跟随当前游戏窗口的左上角坐标');
    check('ghost.mon.btnInit', document.getElementById('btnGhostMon').textContent, '▶ 坐标实时监控');
    // 锁定窗口默认「自动」：列表还没拉到时只有这一项，不能是固定的角色 ID
    check('ghost.win.auto', document.getElementById('ghostWin').options[0].textContent, '自动（当前前台游戏窗口）');

    // 必填：坐标空着只弹提示，不出结果也不画图
    ghostSet('jy', null, null);
    check('ghost.missingToast', document.getElementById('toast').hidden, false);
    check('ghost.missingResult', document.getElementById('ghostResult').hidden, true);
    document.getElementById('toast').hidden = true;

    // 对角线：X>Y 右下，范围 ±50 再按地图边界收口
    ghostSet('jy', 196, 64);
    check('ghost.jy.dir', ghostCell(0), '右下角（约 70%）');
    check('ghost.jy.range', ghostCell(1), 'X 146 ~ 246 · Y 14 ~ 114');
    check('ghost.jy.hint', document.getElementById('ghostMapHint').hidden, true);

    // 都 <50：左下角，范围压到 0~50
    ghostSet('jy', 20, 30);
    check('ghost.low.dir', ghostCell(0), '左下角（经验规律）');
    check('ghost.low.range', ghostCell(1), 'X 0 ~ 50 · Y 0 ~ 50');

    // 长寿村中部：建议开眼，方向仍按 X>Y 右下
    ghostSet('cs', 100, 80);
    check('ghost.cs.eye', /建议直接开眼/.test(ghostCell(3)), true);
    check('ghost.cs.dir', ghostCell(0), '右下角（约 70%）');

    // 五庄观：不管假坐标在哪都先扫左下
    ghostSet('wz', 40, 40);
    check('ghost.wz.dir', ghostCell(0), '左下角（准确率很高）');

    // 海底迷宫一层 63x47：都 <50 的分支在小地图上同样成立
    ghostSet('h1', 30, 20);
    check('ghost.h1.range', ghostCell(1), 'X 0 ~ 50 · Y 0 ~ 50');

    // 天宫 251x167：都 >150 右上，下界抬到 150
    ghostSet('tg', 200, 200);
    check('ghost.tg.dir', ghostCell(0), '右上角（经验规律）');
    check('ghost.tg.range', ghostCell(1), 'X 150 ~ 250 · Y 150 ~ 250');

    // 超出地图（东海湾 639x118）：给范围提示不隐藏，图示按边界钳制
    ghostSet('dtjw', 700, 20);
    check('ghost.over.hint', document.getElementById('ghostMapHint').hidden, false);
    check('ghost.over.text', /假坐标超出该场景范围（X 0~639，Y 0~118）/.test(document.getElementById('ghostMapHint').textContent), true);
    check('ghost.over.dir', ghostCell(0), '下侧（优先左下）（经验规律）');

    // 北俱芦洲：X<Y 左上，X 下界 51-50=1 不能按地图边界硬抬
    ghostSet('bj', 51, 60);
    check('ghost.bj.dir', ghostCell(0), '左上角（约 70%）');
    check('ghost.bj.range', ghostCell(1), 'X 1 ~ 101 · Y 10 ~ 110');

    // 地图图层：4 块压暗 + 1 个亮窗 + 1 个红块 + 1 个橙点
    check('ghost.map.shown', document.getElementById('ghostMapBox').hidden, false);
    check('ghost.map.dims', ghostLayers('ghost-dim'), 4);
    check('ghost.map.range', ghostLayers('ghost-range'), 1);
    check('ghost.map.red', ghostLayers('ghost-red'), 1);
    check('ghost.map.dot', ghostLayers('ghost-dot'), 1);
    check('ghost.map.size', document.getElementById('ghostMapBox').clientWidth > 60, true);

    // 规律速查：展开出 10 行，再收起
    document.getElementById('btnGhostRule').click();
    check('ghost.rule.open', document.getElementById('ghostRuleBody').hidden, false);
    check('ghost.rule.rows', document.querySelectorAll('#ghostRuleBody tbody tr').length, 10);
    check('ghost.rule.btn', document.getElementById('btnGhostRule').textContent, '收起');
    document.getElementById('btnGhostRule').click();
    check('ghost.rule.closed', document.getElementById('ghostRuleBody').hidden, true);

    // 窗口边缘条与表单行分组：改版时别把行又合回去
    check('win.edges', document.querySelectorAll('#winEdges [data-hit]').length, 8);
    check('attr.form.rows', document.querySelectorAll('.attr-form > .field-row').length, 3);
    check('attr.row.pick', document.querySelectorAll('.attr-pick-row .field').length, 2);
    check('attr.row.base', document.querySelectorAll('.attr-base-row .field').length, 3);
    check('xiu.row.type', document.querySelectorAll('.xiu-type-row .field').length, 1);
    check('xiu.row.prog', document.querySelectorAll('.xiu-form > .xiu-prog-row').length, 2);
    check('xiu.row.prog.fields', document.querySelectorAll('.xiu-prog-row .field').length, 4);
    check('xiu.row.cost.fields', document.querySelectorAll('.xiu-cost-row .field').length, 3);
    check('ghost.mon.panel', !!document.querySelector('.ghost-mon #ghostMonStatus'), true);

    // 外观弹窗：三行设置 + 默认说明（沙盒 app\data 里没有 ui_look.txt，状态就是默认外观）
    document.getElementById('btnLook').click();
    check('look.open', document.getElementById('lookDlg').hidden, false);
    check('look.rows', document.querySelectorAll('#lookDlg .look-row').length, 3);
    check('look.bgNote', document.getElementById('lookBgNote').textContent, '默认渐变背景');
    check('look.iconNote', document.getElementById('lookIconNote').textContent, '默认宝箱图标');
    check('look.clearDisabled', document.getElementById('btnLookBgClear').disabled
        && document.getElementById('btnLookIconClear').disabled, true);
    check('look.resetDisabled', document.getElementById('btnLookReset').disabled, true);
    check('look.noBgClass', document.body.classList.contains('has-bg'), false);
    document.getElementById('btnLookClose').click();
    check('look.closed', document.getElementById('lookDlg').hidden, true);

    // 导航顺序：算账类在前，只查信息的「维护公告」「在线更新」排最后
    var tabNames = Array.prototype.map.call(document.querySelectorAll('.tabs .tab'), function (e) {
        return e.textContent.trim();
    });
    check('nav.order', tabNames.join('|'),
        '属性换算|修炼消耗|宠环任务|宝石成本|汇率换算|捉鬼定位|OCR 答题|神器攻略|定时提醒|维护公告|在线更新');

    // 收尾：停在捉鬼页，摆好一组常见数据，-KeepOpen 时截图能核对表格与地图
    ghostSet('jy', 196, 64);
    document.querySelector('.content').scrollTop = document.getElementById('ghostMapBox').offsetTop - 40;

    out.notes.push('version=' + document.getElementById('verChip').textContent);
    out.notes.push('clock=' + document.getElementById('clock').textContent);
    out.failed = out.checks.filter(function (r) { return r.indexOf('FAIL') === 0; }).length;
    return JSON.stringify(out);
    } catch (e) {
        out.checks.push('FAIL exception: ' + ((e && e.message) || e));
        out.notes.push('stack: ' + (e && e.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : '?'));
        out.failed = 1;
        return JSON.stringify(out);
    }
})()
