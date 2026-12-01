/* 手机入口用的二维码：byte 模式 + 纠错等级 M + 版本 1~10，固定掩码 2。
   目的只有一个——把局域网地址画成能扫的方块，所以不追求通用性：
   数据短（一个 URL）、字符集固定（UTF-8）、没有 ECI/日文/数字压缩。
   规范：ISO/IEC 18004；表值可在任意 QR 库的版本表里核对。 */
(function (global) {
    'use strict';

    /* [总码字数, 每块纠错码字, 组1块数, 组1数据码字, 组2块数, 组2数据码字]（纠错 M） */
    var VER_M = [
        null,
        [26, 10, 1, 16, 0, 0],
        [44, 16, 1, 28, 0, 0],
        [70, 26, 1, 44, 0, 0],
        [100, 18, 2, 32, 0, 0],
        [134, 24, 2, 43, 0, 0],
        [172, 16, 4, 27, 0, 0],
        [196, 18, 4, 31, 0, 0],
        [242, 22, 2, 38, 2, 39],
        [292, 22, 3, 36, 2, 37],
        [346, 26, 4, 43, 1, 44]
    ];

    /* 校正图形中心（版本 2 起；与三个定位图形重叠的组合跳过） */
    var ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

    var MASK = 2;

    /* ---- GF(256)，本原多项式 0x11D ---- */
    var EXP = new Array(512);
    var LOG = new Array(256);
    (function () {
        var x = 1;
        for (var i = 0; i < 255; i++) {
            EXP[i] = x;
            LOG[x] = i;
            x <<= 1;
            if (x & 0x100) { x ^= 0x11d; }
        }
        for (var j = 255; j < 512; j++) { EXP[j] = EXP[j - 255]; }
    })();

    function gfMul(a, b) {
        if (a === 0 || b === 0) { return 0; }
        return EXP[LOG[a] + LOG[b]];
    }

    function genPoly(degree) {
        var poly = [1];
        for (var i = 0; i < degree; i++) {
            var next = [];
            for (var j = 0; j <= poly.length; j++) { next.push(0); }
            for (var k = 0; k < poly.length; k++) {
                next[k] ^= poly[k];
                next[k + 1] ^= gfMul(poly[k], EXP[i]);
            }
            poly = next;
        }
        return poly;
    }

    function rsRemainder(data, ecLen) {
        var gen = genPoly(ecLen);
        var res = [];
        for (var i = 0; i < ecLen; i++) { res.push(0); }
        for (var d = 0; d < data.length; d++) {
            var factor = data[d] ^ res[0];
            res.shift();
            res.push(0);
            if (factor !== 0) {
                for (var j = 0; j < ecLen; j++) { res[j] ^= gfMul(gen[j + 1], factor); }
            }
        }
        return res;
    }

    /* ---- 文本 -> UTF-8 字节 ---- */
    function utf8Bytes(s) {
        var out = [];
        for (var i = 0; i < s.length; i++) {
            var c = s.charCodeAt(i);
            if (c < 0x80) {
                out.push(c);
            } else if (c < 0x800) {
                out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
            } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
                var c2 = s.charCodeAt(i + 1);
                if (c2 >= 0xdc00 && c2 <= 0xdfff) {
                    var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
                    out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
                    i++;
                    continue;
                }
                out.push(0xef, 0xbf, 0xbd);
            } else {
                out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
            }
        }
        return out;
    }

    /* ---- 码字序列：数据 + 纠错，按块交织 ---- */
    function codewords(bytes, version) {
        var p = VER_M[version];
        var dataCap = p[2] * p[3] + p[4] * p[5];
        var bits = [];
        function put(value, len) {
            for (var i = len - 1; i >= 0; i--) { bits.push((value >>> i) & 1); }
        }

        put(4, 4); /* byte 模式 */
        put(bytes.length, version < 10 ? 8 : 16);
        for (var i = 0; i < bytes.length; i++) { put(bytes[i], 8); }

        var room = dataCap * 8 - bits.length;
        put(0, Math.min(4, room));
        while (bits.length % 8 !== 0) { bits.push(0); }

        var data = [];
        for (var b = 0; b < bits.length; b += 8) {
            var v = 0;
            for (var k = 0; k < 8; k++) { v = (v << 1) | bits[b + k]; }
            data.push(v);
        }
        var pad = [0xec, 0x11];
        for (var n = 0; data.length < dataCap; n++) { data.push(pad[n & 1]); }

        var blocks = [];
        var at = 0;
        var blockCount = p[2] + p[4];
        for (var bi = 0; bi < blockCount; bi++) {
            var count = bi < p[2] ? p[3] : p[5];
            var chunk = data.slice(at, at + count);
            at += count;
            blocks.push({ data: chunk, ec: rsRemainder(chunk, p[1]) });
        }

        var out = [];
        var maxData = 0;
        for (var m1 = 0; m1 < blocks.length; m1++) { maxData = Math.max(maxData, blocks[m1].data.length); }
        for (var c1 = 0; c1 < maxData; c1++) {
            for (var m2 = 0; m2 < blocks.length; m2++) {
                if (c1 < blocks[m2].data.length) { out.push(blocks[m2].data[c1]); }
            }
        }
        for (var c2 = 0; c2 < p[1]; c2++) {
            for (var m3 = 0; m3 < blocks.length; m3++) { out.push(blocks[m3].ec[c2]); }
        }
        return out;
    }

    /* ---- 矩阵：功能图形 -> 数据 -> 掩码 ---- */
    function buildMatrix(version, code) {
        var size = version * 4 + 17;
        var mod = [];
        var fn = [];
        var y;
        for (y = 0; y < size; y++) {
            mod.push([]);
            fn.push([]);
            for (var x = 0; x < size; x++) { mod[y].push(0); fn[y].push(false); }
        }

        function setFn(x, y, dark) {
            if (x < 0 || y < 0 || x >= size || y >= size) { return; }
            mod[y][x] = dark ? 1 : 0;
            fn[y][x] = true;
        }

        function drawFinder(cx, cy) {
            for (var dy = -4; dy <= 4; dy++) {
                for (var dx = -4; dx <= 4; dx++) {
                    var dist = Math.max(Math.abs(dx), Math.abs(dy));
                    setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4);
                }
            }
        }

        drawFinder(3, 3);
        drawFinder(size - 4, 3);
        drawFinder(3, size - 4);

        for (var t = 8; t < size - 8; t++) {
            setFn(t, 6, t % 2 === 0);
            setFn(6, t, t % 2 === 0);
        }

        var centers = ALIGN[version];
        for (var ai = 0; ai < centers.length; ai++) {
            for (var aj = 0; aj < centers.length; aj++) {
                var ax = centers[ai];
                var ay = centers[aj];
                var corner = (ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6);
                if (corner) { continue; }
                for (var dy2 = -2; dy2 <= 2; dy2++) {
                    for (var dx2 = -2; dx2 <= 2; dx2++) {
                        setFn(ax + dx2, ay + dy2, Math.max(Math.abs(dx2), Math.abs(dy2)) !== 1);
                    }
                }
            }
        }

        /* 格式信息（15 位，纠错 M 即 00），固定掩码 */
        (function () {
            var data = (0 /* M */ << 3) | MASK;
            var rem = data;
            for (var i = 0; i < 10; i++) { rem = (rem << 1) ^ ((rem >>> 9) * 0x537); }
            var bits = ((data << 10) | rem) ^ 0x5412;
            function bit(i) { return ((bits >>> i) & 1) === 1; }
            for (var j = 0; j <= 5; j++) { setFn(8, j, bit(j)); }
            setFn(8, 7, bit(6));
            setFn(8, 8, bit(7));
            setFn(7, 8, bit(8));
            for (var k = 9; k < 15; k++) { setFn(14 - k, 8, bit(k)); }
            for (var m = 0; m < 8; m++) { setFn(size - 1 - m, 8, bit(m)); }
            for (var n = 8; n < 15; n++) { setFn(8, size - 15 + n, bit(n)); }
            setFn(8, size - 8, true);
        })();

        /* 版本信息（18 位，版本 7 起） */
        if (version >= 7) {
            var rem2 = version;
            for (var r = 0; r < 12; r++) { rem2 = (rem2 << 1) ^ ((rem2 >>> 11) * 0x1f25); }
            var vbits = (version << 12) | rem2;
            for (var b = 0; b < 18; b++) {
                var dark = ((vbits >>> b) & 1) === 1;
                var a = size - 11 + (b % 3);
                var c = Math.floor(b / 3);
                setFn(a, c, dark);
                setFn(c, a, dark);
            }
        }

        /* 数据：右下角起，两列一组蛇形放置 */
        var idx = 0;
        var total = code.length * 8;
        for (var right = size - 1; right >= 1; right -= 2) {
            if (right === 6) { right = 5; }
            for (var vert = 0; vert < size; vert++) {
                for (var pair = 0; pair < 2; pair++) {
                    var px = right - pair;
                    var upward = ((right + 1) & 2) === 0;
                    var py = upward ? size - 1 - vert : vert;
                    if (!fn[py][px] && idx < total) {
                        mod[py][px] = (code[idx >>> 3] >>> (7 - (idx & 7))) & 1;
                        idx++;
                    }
                }
            }
        }

        /* 掩码 2：x % 3 == 0 的列取反 */
        for (var my = 0; my < size; my++) {
            for (var mx = 0; mx < size; mx++) {
                if (!fn[my][mx] && mx % 3 === 0) { mod[my][mx] ^= 1; }
            }
        }

        return { version: version, size: size, modules: mod };
    }

    function matrix(text) {
        var bytes = utf8Bytes(text);
        var version = 0;
        for (var v = 1; v <= 10; v++) {
            var p = VER_M[v];
            var cap = (p[2] * p[3] + p[4] * p[5]) * 8;
            var lenBits = v < 10 ? 8 : 16;
            if (4 + lenBits + bytes.length * 8 <= cap) { version = v; break; }
        }
        if (version === 0) { throw new Error('qr: text too long'); }
        return buildMatrix(version, codewords(bytes, version));
    }

    /* 画到 canvas：白底 + 4 模块静区，深色方块。返回二维码版本与每格像素。 */
    function draw(canvas, text, pixelSize) {
        var m = matrix(text);
        var quiet = 4;
        var total = m.size + quiet * 2;
        var scale = Math.max(1, Math.floor((pixelSize || 180) / total));
        var dim = total * scale;
        canvas.width = dim;
        canvas.height = dim;
        var g = canvas.getContext('2d');
        g.fillStyle = '#ffffff';
        g.fillRect(0, 0, dim, dim);
        g.fillStyle = '#16191f';
        for (var y = 0; y < m.size; y++) {
            for (var x = 0; x < m.size; x++) {
                if (m.modules[y][x]) {
                    g.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
                }
            }
        }
        return { version: m.version, size: m.size, scale: scale, pixels: dim };
    }

    global.Qr = { matrix: matrix, draw: draw };
})(typeof window !== 'undefined' ? window : this);
