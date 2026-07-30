/* app.js — Martin & SN0RLAX RWPA dashboard.
   Vanilla, no dependencies, no build step. Reads window.VAL_DATA, which is
   emitted by `python3 -m valorant_impact.dashboard_data`.

   Six jobs: theme button, hash routing, the cumulative walk, the cohort
   tables, the match view with its round ledger, and the caveat plumbing.

   The payload carries its own dictionary (VAL_DATA.dict) and caveat set
   (VAL_DATA.meta.cav). Nothing here hardcodes what a metric means or how it
   should be formatted — if a definition is wrong, fix the extractor, not this
   file. That is the whole point of shipping the dictionary alongside the
   numbers.

   Honesty rules this file enforces, because the release does:
     - VAL_DATA.meta.gate.rank_players is false, so the two players are never
       decorated with a winner: no arrows, no highlight, no "leader" column.
     - An excluded round has no RWPA keys at all. It renders as an em dash and
       a reason, never as 0.00, because 0.00 would be a fabrication.
     - A per-100 rate is suppressed where the match has fewer than
       gate.min_elig_rounds_for_rate eligible rounds (r100_ok === false).
     - Every metric whose dict tier is not "h" is drawn demoted and flagged. */
(function () {
  "use strict";

  var D = window.VAL_DATA;
  var root = document.documentElement;
  root.classList.add("js");

  if (!D) {
    document.querySelector(".shell").innerHTML =
      '<p class="note">data.js did not load. Rebuild it with ' +
      '<code>python3 -m valorant_impact.dashboard_data --output dashboard/data.js</code>.</p>';
    return;
  }

  var PLAYERS = ["m", "s"];
  var NAME = { m: D.players.m.riot, s: D.players.s.riot };
  var SHORT = { m: "MartinLutherKing", s: "SN0RLAX" };

  /* ---------- theme ---------- */
  var themeBtn = document.querySelector(".theme-toggle");
  function paintTheme() {
    var dark = root.dataset.theme === "dark";
    themeBtn.textContent = dark ? "◑ light" : "◐ dark";
    themeBtn.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
  }
  paintTheme();
  themeBtn.addEventListener("click", function () {
    root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem("rwpa-theme", root.dataset.theme); } catch (e) {}
    paintTheme();
    if (currentMatch) renderStrip(currentMatch);
    renderWalk();
  });

  /* ---------- formatting ---------- */
  /* Every number on the page goes through here so a format lives in exactly one
     place: VAL_DATA.meta.fmt, keyed off the metric's dict entry. */
  function fmtSpec(spec, v) {
    if (v === null || v === undefined) return "—";
    if (spec && spec.kind === "string") return String(v);
    if (spec && spec.kind === "boolean") return v ? "yes" : "no";
    if (spec && spec.kind === "duration_ms") {
      var s = Math.round(v / 1000);
      return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    }
    var n = Number(v);
    if (!isFinite(n)) return "—";
    if (spec && spec.mult) n *= spec.mult;
    var dec = spec && spec.dec !== undefined ? spec.dec : 2;
    var out = Math.abs(n).toFixed(dec);
    var sign = n < 0 ? "−" : (spec && spec.sign ? "+" : "");
    /* An exact zero takes no sign at all — it is the absence of an event, not a
       positive one, and the sign glyph is a load-bearing channel (CSS rule 2).
       A tiny negative that ROUNDS to zero still prints "+" rather than "−0.000". */
    if (spec && spec.sign && Number(out) === 0) sign = n === 0 ? "" : "+";
    if (spec && spec.group) out = Number(out).toLocaleString();
    return sign + out + ((spec && spec.suf) || "");
  }
  function fmtKey(key, v) {
    var meta = D.dict[key];
    return fmtSpec(D.meta.fmt[meta ? meta.fmt : "n2"], v);
  }
  function signed(v, dec) {
    return fmtSpec({ dec: dec === undefined ? 3 : dec, sign: true }, v);
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function svgEl(tag, attrs) {
    var n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs) if (attrs[k] !== null && attrs[k] !== undefined) n.setAttribute(k, attrs[k]);
    return n;
  }
  /* Rule 2 in the CSS: green is "this moved the team's chance up", red is
     "down", and a zero is neither — it is the absence of an event, and ~38% of
     kill-credit cells and ~35% of death-debit cells are exactly zero. This
     never runs on a name, a neutral count, or a win/loss chip. */
  function signCls(v) { return v > 0 ? "pos" : v < 0 ? "neg" : "zero"; }

  /* ---------- caveats ---------- */
  /* A caveat id resolves to {sev,t,b,src}. Blocking caveats are printed in full
     at the foot of the page; the inline affordance is a marker that reveals the
     text on hover and on focus, so the boundary travels with the number. */
  function caveatMark(ids) {
    if (!ids || !ids.length) return null;
    var block = ids.filter(function (id) {
      return D.meta.cav[id] && D.meta.cav[id].sev === "block";
    });
    var span = el("span", "tier-flag", block.length ? "why" : "note");
    span.setAttribute("tabindex", "0");
    span.title = ids.map(function (id) {
      var c = D.meta.cav[id];
      return c ? c.t + " — " + c.b : id;
    }).join("\n\n");
    return span;
  }
  function tierFlag(key) {
    var meta = D.dict[key];
    if (!meta || meta.tier === "h") return null;
    var t = D.meta.tier[meta.tier];
    var span = el("span", "tier-flag", t.lbl.slice(0, 4));
    span.title = t.lbl + " — " + t.blurb;
    return span;
  }

  /* Reference scale for the unsigned bars in the round sheet. Computed once
     over all 752 player-rounds and cached. It must NEVER be recomputed from the
     round being drawn: normalising head-to-head would pin the larger of the two
     values to a full bar on every row of every round and manufacture 17 matches
     of blowouts out of a corpus whose headline difference does not clear zero. */
  var P95 = (function () {
    var acc = { dmg: [], lv: [], cr: [] };
    D.matches.forEach(function (m) {
      m.rs.forEach(function (r) {
        PLAYERS.forEach(function (pid) {
          var pr = r.p[pid];
          if (!pr) return;
          Object.keys(acc).forEach(function (k) {
            if (typeof pr[k] === "number") acc[k].push(pr[k]);
          });
        });
      });
    });
    var out = {};
    Object.keys(acc).forEach(function (k) {
      var v = acc[k].sort(function (a, b) { return a - b; });
      out[k] = v[Math.floor(v.length * 0.95)] || 1;
    });
    return out;
  })();

  /* ============================ COHORT VIEW ============================ */

  var vCohort = document.getElementById("view-cohort");
  var vMatch = document.getElementById("view-match");

  /* Every round of the cohort, flattened in play order. This is the x-axis of
     the walk and the spine of most cohort-level arithmetic. */
  var SEQ = [];
  D.matches.forEach(function (m) {
    m.rs.forEach(function (r) { SEQ.push({ m: m, r: r }); });
  });

  function renderHeader() {
    var c = D.meta.cohort;
    /* the cohort eyebrow used to repeat this line 90px lower down; the header
       is the one place it belongs */
    document.querySelector("[data-header-meta]").textContent =
      c.matches + " matches · " + c.rec.w + "W " + c.rec.l + "L" + (c.rec.d ? " " + c.rec.d + "D" : "") +
      " · " + c.elig_rounds + "/" + c.raw_rounds + " rounds · " + D.meta.season;
  }

  /* ---------- the walk ---------- */
  /* Cumulative headline RWPA over every round in order. Excluded rounds carry no
     value, so the line is flat across them and the flat span is shaded — the
     gap is drawn, not hidden. The interval brackets in the right gutter are on
     the same y-scale on purpose: they are wider than the whole walk, which is
     the honest headline of this dataset. */
  /* The viewBox is sized to the container in CSS pixels, 1 user unit = 1 px, so
     the tick and label text renders at the size it is written at whatever the
     screen width. A fixed 1000-unit viewBox scaled to a 335px phone shrinks
     10.5px ticks to 3.5px, which is how a chart becomes decoration. */
  var H = 300, PAD_L = 40, PAD_T = 18, PAD_B = 26;
  var W = 1000, PAD_R = 128;
  var walkNode = document.querySelector("[data-walk]");
  var walkFig = document.querySelector("[data-walk-figure]");
  var walkReadout = document.querySelector("[data-walk-readout]");
  var walkGeom = null;

  function cumulative(pid) {
    var run = 0, out = [];
    SEQ.forEach(function (s) {
      var pr = s.r.p[pid];
      if (s.r.el && pr && typeof pr.rw === "number") run += pr.rw;
      out.push(run);
    });
    return out;
  }

  function renderWalk() {
    while (walkFig.childNodes.length > 2) walkFig.removeChild(walkFig.lastChild);
    W = Math.max(320, Math.round(walkFig.clientWidth || walkNode.clientWidth || 1000));
    PAD_R = W < 640 ? 74 : 128;
    walkFig.setAttribute("viewBox", "0 0 " + W + " " + H);

    var series = { m: cumulative("m"), s: cumulative("s") };
    var lo = 0, hi = 0;
    PLAYERS.forEach(function (pid) {
      series[pid].forEach(function (v) { lo = Math.min(lo, v); hi = Math.max(hi, v); });
      var ci = D.overall.p[pid].rw;
      lo = Math.min(lo, ci.lo); hi = Math.max(hi, ci.hi);
    });
    var pad = (hi - lo) * 0.08;
    lo -= pad; hi += pad;

    var plotW = W - PAD_L - PAD_R;
    var x = function (i) { return PAD_L + (SEQ.length < 2 ? 0 : (i / (SEQ.length - 1)) * plotW); };
    var y = function (v) { return PAD_T + (1 - (v - lo) / (hi - lo)) * (H - PAD_T - PAD_B); };
    walkGeom = { x: x, y: y, series: series };

    var g = svgEl("g", {});

    /* y grid + ticks at whole RWPA units */
    var step = (hi - lo) > 14 ? 4 : 2;
    for (var t = Math.ceil(lo / step) * step; t <= hi; t += step) {
      g.appendChild(svgEl("line", { class: t === 0 ? "walk-axis" : "walk-grid",
        x1: PAD_L, x2: W - PAD_R, y1: y(t), y2: y(t) }));
      var lab = svgEl("text", { class: "walk-tick", x: PAD_L - 7, y: y(t) + 3.5, "text-anchor": "end" });
      lab.textContent = (t > 0 ? "+" : "") + t;
      g.appendChild(lab);
    }

    /* shade the spans where nothing was measured */
    var runStart = null;
    SEQ.forEach(function (s, i) {
      if (!s.r.el && runStart === null) runStart = i;
      if ((s.r.el || i === SEQ.length - 1) && runStart !== null) {
        g.appendChild(svgEl("rect", { class: "walk-band", fill: "var(--line)", opacity: .5,
          x: x(runStart), y: PAD_T, width: Math.max(1.2, x(i) - x(runStart)), height: H - PAD_T - PAD_B }));
        runStart = null;
      }
    });

    /* match boundaries */
    var acc = 0;
    D.matches.forEach(function (m, mi) {
      if (mi > 0) g.appendChild(svgEl("line", { class: "walk-sep", x1: x(acc), x2: x(acc), y1: PAD_T, y2: H - PAD_B }));
      acc += m.rs.length;
    });

    /* the two lines */
    PLAYERS.forEach(function (pid) {
      var dd = series[pid].map(function (v, i) { return (i ? "L" : "M") + x(i).toFixed(2) + " " + y(v).toFixed(2); }).join(" ");
      g.appendChild(svgEl("path", { class: "walk-line " + pid, d: dd }));
    });

    /* interval gutter — same scale as the walk */
    var narrow = W < 640;
    var gx = W - PAD_R + (narrow ? 20 : 34);
    var gstep = narrow ? 20 : 26;
    g.appendChild(svgEl("line", { class: "walk-grid", x1: W - PAD_R + 8, x2: W - PAD_R + 8, y1: PAD_T, y2: H - PAD_B }));
    /* the two totals differ by less than one round of RWPA, so their labels
       collide at this scale. Nudge them apart rather than overprint — but nudge
       the LABEL only; the marker stays on its true value. */
    var labelY = {};
    (function () {
      var mv = walkLabelY(D.overall.p.m.rw.v), sv = walkLabelY(D.overall.p.s.rw.v);
      if (Math.abs(mv - sv) < 13) {
        var mid = (mv + sv) / 2;
        labelY.m = mv <= sv ? mid - 7 : mid + 7;
        labelY.s = mv <= sv ? mid + 7 : mid - 7;
      }
      function walkLabelY(v) { return y(v); }
    })();
    PLAYERS.forEach(function (pid, k) {
      var ci = D.overall.p[pid].rw;
      var hue = "var(--" + (pid === "m" ? "martin" : "snorlax") + ")";
      var cx = gx + k * gstep;
      g.appendChild(svgEl("line", { x1: cx, x2: cx, y1: y(ci.hi), y2: y(ci.lo),
        stroke: hue, "stroke-width": 2, opacity: .45 }));
      [ci.lo, ci.hi].forEach(function (v) {
        g.appendChild(svgEl("line", { x1: cx - 5, x2: cx + 5, y1: y(v), y2: y(v),
          stroke: hue, "stroke-width": 2, opacity: .45 }));
      });
      g.appendChild(svgEl("circle", { cx: cx, cy: y(ci.v), r: 3.5, fill: hue }));
      /* narrow screens have no room for a label beside the bracket, so it goes
         above the whisker instead of off the right edge */
      var lab = narrow
        ? svgEl("text", { class: "walk-end " + pid, x: cx, y: y(ci.hi) - 6, "text-anchor": "middle" })
        : svgEl("text", { class: "walk-end " + pid, x: cx + 9, y: (labelY[pid] || y(ci.v)) + 4 });
      lab.textContent = signed(ci.v, 2);
      g.appendChild(lab);
    });
    var gl = svgEl("text", { class: "walk-tick", x: gx + gstep / 2, y: H - PAD_B + 15, "text-anchor": "middle" });
    gl.textContent = narrow ? "95% CI" : "95% interval";
    g.appendChild(gl);

    /* x ticks: the x-axis is a timeline, so label the first match of each play
       date rather than every nth match — 17 matches sit on only 10 dates. */
    var acc2 = 0, seenDate = null, lastLabelX = -1e9;
    D.matches.forEach(function (m) {
      if (m.det !== seenDate) {
        seenDate = m.det;
        /* skip a label rather than overprint one when the axis gets tight */
        if (x(acc2) - lastLabelX > (narrow ? 46 : 34)) {
          lastLabelX = x(acc2);
          var tx = svgEl("text", { class: "walk-tick", x: x(acc2) + 3, y: H - PAD_B + 15 });
          tx.textContent = m.det.slice(5).replace("-", "/");
          g.appendChild(tx);
        }
      }
      acc2 += m.rs.length;
    });

    g.appendChild(svgEl("line", { class: "walk-cursor", x1: 0, x2: 0, y1: PAD_T, y2: H - PAD_B }));
    walkFig.appendChild(g);

    var hit = svgEl("rect", { class: "walk-hit", x: PAD_L, y: PAD_T, width: plotW, height: H - PAD_T - PAD_B });
    walkFig.appendChild(hit);

    walkFig.querySelector("[data-walk-desc]").textContent =
      "Cumulative round win probability added over " + SEQ.length + " rounds. " +
      SHORT.m + " ends at " + signed(D.overall.p.m.rw.v, 2) + " and " +
      SHORT.s + " at " + signed(D.overall.p.s.rw.v, 2) +
      ". Both 95% intervals include zero.";
  }

  function walkAt(i) {
    var s = SEQ[i];
    if (!s) return;
    var cursor = walkFig.querySelector(".walk-cursor");
    cursor.setAttribute("x1", walkGeom.x(i));
    cursor.setAttribute("x2", walkGeom.x(i));
    walkNode.classList.add("is-live");
    var lines = [
      "<b>" + s.m.map + " · " + s.m.det + " · " + s.m.res + "</b>",
      "Round " + s.r.n + (s.r.el ? "" : " · not measured"),
    ];
    PLAYERS.forEach(function (pid) {
      var pr = s.r.p[pid];
      var cum = walkGeom.series[pid][i];
      var delta = s.r.el && pr && typeof pr.rw === "number" ? signed(pr.rw, 3) : "—";
      lines.push(SHORT[pid] + " " + signed(cum, 2) + " (" + delta + ")");
    });
    walkReadout.innerHTML = lines.join("<br>");
  }

  function walkIndexFromEvent(ev) {
    var box = walkFig.getBoundingClientRect();
    var px = ((ev.clientX - box.left) / box.width) * W;
    var frac = (px - PAD_L) / (W - PAD_L - PAD_R);
    return Math.max(0, Math.min(SEQ.length - 1, Math.round(frac * (SEQ.length - 1))));
  }
  walkFig.addEventListener("pointermove", function (ev) { walkAt(walkIndexFromEvent(ev)); });
  walkFig.addEventListener("pointerleave", function () { walkNode.classList.remove("is-live"); });
  walkFig.addEventListener("click", function (ev) {
    var s = SEQ[walkIndexFromEvent(ev)];
    if (s) location.hash = "#/m/" + s.m.id;
  });


  /* ---------- credit-type waterfall ---------- */
  /* The only headline-tier object in the payload that nothing rendered, and it
     answers the question the page provokes and never settles: why are two
     totals this close when the two players are not alike? Because each is the
     residue of about forty units of churn either way. Martin's +4.746 is
     +38.148 of kill credit against −35.810 of death debit.
     dict.comp.def forbids reading the five as five separate skills, so this is
     drawn as a flow into one net — never five ranked bars, never sorted. */
  var COMP_LABEL = {
    kill_credit: "Kill credit", death_debit: "Death debit",
    plant: "Plant", defuse: "Defuse", alive_clock: "Clock",
  };

  function renderWaterfall(pid) {
    var comp = D.overall.p[pid].comp;
    var net = D.overall.p[pid].rw.v;
    var lo = 0, hi = 0, run = 0;
    comp.forEach(function (c) { run += c.v; lo = Math.min(lo, run); hi = Math.max(hi, run); });
    /* one shared domain across both players so the two figures are comparable
       without either being scaled to the other */
    var dom = 0;
    PLAYERS.forEach(function (q) {
      var r2 = 0;
      D.overall.p[q].comp.forEach(function (c) {
        r2 += c.v;
        dom = Math.max(dom, Math.abs(r2), Math.abs(c.v));
      });
    });
    dom = Math.ceil(dom / 10) * 10;

    var W = 460, rowH = 22, padL = 92, padR = 54;
    var H = comp.length * rowH + 30;
    var x = function (v) { return padL + ((v + dom) / (2 * dom)) * (W - padL - padR); };

    var fig = el("div", "fig");
    fig.appendChild(el("p", "fig-title", "How " + SHORT[pid] + " got to " + signed(net, 3)));
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img" });
    var t = svgEl("title", {});
    t.textContent = "Credit-type decomposition for " + SHORT[pid] +
      ", five steps summing to " + signed(net, 3) + ".";
    svg.appendChild(t);

    svg.appendChild(svgEl("line", { class: "zero-line", x1: x(0), x2: x(0), y1: 4, y2: comp.length * rowH + 2 }));

    run = 0;
    comp.forEach(function (c, i) {
      var y = 6 + i * rowH;
      var from = run, to = run + c.v;
      run = to;
      svg.appendChild(svgEl("rect", {
        class: "step " + (c.v >= 0 ? "pos" : "neg"),
        x: x(Math.min(from, to)), y: y,
        width: Math.max(1, Math.abs(x(to) - x(from))), height: rowH - 8,
      }));
      var lab = svgEl("text", { x: padL - 8, y: y + 9, "text-anchor": "end" });
      lab.textContent = COMP_LABEL[c.ct] || c.ct;
      svg.appendChild(lab);
      var val = svgEl("text", { class: "val", x: W - padR + 6, y: y + 9 });
      val.textContent = signed(c.v, 2);
      svg.appendChild(val);
    });

    var ny = 6 + comp.length * rowH;
    svg.appendChild(svgEl("line", { class: "axis-line", x1: padL, x2: W - padR, y1: ny - 3, y2: ny - 3 }));
    var nl = svgEl("text", { x: padL - 8, y: ny + 11, "text-anchor": "end" });
    nl.textContent = "Net";
    svg.appendChild(nl);
    svg.appendChild(svgEl("circle", { class: "net", cx: x(net), cy: ny + 7, r: 3.5 }));
    var nv = svgEl("text", { class: "val", x: W - padR + 6, y: ny + 11 });
    nv.textContent = signed(net, 2);
    svg.appendChild(nv);

    fig.appendChild(svg);
    return fig;
  }

  /* ---------- scenario sensitivity ---------- */
  /* c_no_rank is a blocking caveat and it claims the point ordering reverses
     when the four inactivity-affected matches are dropped. The page asserted
     that in prose and never showed it. The contrast runs +0.239 -> +0.530 ->
     -0.352 across the three scenarios while neither player's own interval ever
     clears zero and the duo's always does. The zero rule is the hero here, not
     the ordering. */
  function renderScenarios() {
    var scen = D.overall.scen;
    var groups = [
      ["m", SHORT.m], ["s", SHORT.s],
      ["contrast", "Difference"], ["duo", "Together"],
    ];
    var lo = 0, hi = 0;
    scen.forEach(function (sc) {
      groups.forEach(function (g) {
        var e = sc.e[g[0]];
        if (!e) return;
        lo = Math.min(lo, e.lo); hi = Math.max(hi, e.hi);
      });
    });
    var pad = (hi - lo) * 0.06;
    lo -= pad; hi += pad;

    /* The group name gets its own line. Sharing a baseline with the first
       scenario row put "MartinLutherKing" on top of "All 17 matches". */
    var W = 1000, padL = 212, padR = 70, rowH = 17, headH = 17, groupGap = 12;
    var H = groups.length * (scen.length * rowH + headH + groupGap) + 20;
    var x = function (v) { return padL + ((v - lo) / (hi - lo)) * (W - padL - padR); };

    var fig = el("div", "fig");
    fig.appendChild(el("p", "fig-title", "Every estimand, under all three eligibility scenarios"));
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img" });
    var t = svgEl("title", {});
    t.textContent = "Forest plot: four estimands across three scenarios, all on one scale, " +
      "with the zero rule running unbroken down the figure.";
    svg.appendChild(t);
    svg.appendChild(svgEl("line", { class: "zero-line", x1: x(0), x2: x(0), y1: 2, y2: H - 18 }));

    var y = 6;
    groups.forEach(function (g) {
      var gl = svgEl("text", { x: 0, y: y + 9 });
      gl.textContent = g[1];
      gl.setAttribute("font-weight", "600");
      if (g[0] === "m" || g[0] === "s") gl.setAttribute("fill", "var(--" + (g[0] === "m" ? "martin" : "snorlax") + ")");
      else gl.setAttribute("fill", "var(--muted)");
      svg.appendChild(gl);
      y += headH;
      scen.forEach(function (sc) {
        var e = sc.e[g[0]];
        if (!e) { y += rowH; return; }
        var cy = y + 7;
        svg.appendChild(svgEl("line", {
          x1: x(e.lo), x2: x(e.hi), y1: cy, y2: cy,
          stroke: "var(--muted)", "stroke-width": e.z ? 2.5 : 1.5, opacity: e.z ? 1 : .7,
        }));
        svg.appendChild(svgEl("circle", { cx: x(e.v), cy: cy, r: 2.6, fill: "var(--text)" }));
        var sl = svgEl("text", { x: padL - 8, y: cy + 3.5, "text-anchor": "end" });
        sl.textContent = sc.lbl;
        svg.appendChild(sl);
        var vv = svgEl("text", { class: e.z ? "val" : "", x: W - padR + 5, y: cy + 3.5 });
        vv.textContent = signed(e.v, 2) + (e.z ? "  ✓" : "");
        svg.appendChild(vv);
        y += rowH;
      });
      y += groupGap;
    });
    var zl = svgEl("text", { x: x(0), y: H - 4, "text-anchor": "middle" });
    zl.textContent = "0";
    svg.appendChild(zl);
    fig.appendChild(svg);

    var note = el("p", "note");
    note.innerHTML = "Thick bars and a ✓ mark the intervals that exclude zero — only " +
      "<b>Together</b> ever does, in all three scenarios. The difference between the two " +
      "reverses sign across scenarios (" +
      scen.map(function (sc) { return signed(sc.e.contrast.v, 2); }).join(" → ") +
      "), which is why the release does not rank them.";
    fig.appendChild(note);
    return fig;
  }

  /* ---------- verdict ---------- */
  function ciBar(ci, lo, hi) {
    var wrap = el("div", "ci");
    var bar = el("div", "ci-bar");
    var pct = function (v) { return ((v - lo) / (hi - lo)) * 100; };
    var zero = el("div", "ci-zero");
    zero.style.left = pct(0) + "%";
    var range = el("div", "ci-range");
    range.style.left = pct(ci.lo) + "%";
    range.style.width = Math.max(0.6, pct(ci.hi) - pct(ci.lo)) + "%";
    var point = el("div", "ci-point");
    point.style.left = "calc(" + pct(ci.v) + "% - 1px)";
    bar.appendChild(zero); bar.appendChild(range); bar.appendChild(point);
    var scale = el("div", "ci-scale");
    scale.appendChild(el("span", null, signed(ci.lo, 2)));
    scale.appendChild(el("span", null, ci.z ? "excludes zero" : "includes zero"));
    scale.appendChild(el("span", null, signed(ci.hi, 2)));
    wrap.appendChild(bar); wrap.appendChild(scale);
    return wrap;
  }

  function renderVerdict() {
    var host = document.querySelector("[data-verdict]");
    host.innerHTML = "";

    /* one shared scale for both cards, so the two intervals are comparable by eye */
    var lo = 0, hi = 0;
    PLAYERS.forEach(function (pid) {
      var ci = D.overall.p[pid].rw100;
      lo = Math.min(lo, ci.lo); hi = Math.max(hi, ci.hi);
    });
    lo -= 0.4; hi += 0.4;

    PLAYERS.forEach(function (pid) {
      var p = D.overall.p[pid];
      var card = el("div", "card " + pid);
      card.appendChild(el("h3", null, NAME[pid]));

      var big = el("span", "big " + signCls(p.rw.v), signed(p.rw.v, 3));
      card.appendChild(big);
      card.appendChild(el("span", "big-sub",
        signed(p.rw100.v, 3) + " per 100 · " + p.rounds_elig + " eligible rounds"));

      card.appendChild(ciBar(p.rw100, lo, hi));
      var cih = el("p", "note", "95% interval on RWPA per 100 rounds, BCa bootstrap over match clusters.");
      cih.style.marginTop = "6px";
      card.appendChild(cih);

      var line = el("div", "statline");
      [
        ["Action", signed(p.ra, 3)],
        ["Clock", signed(p.rc, 3)],
        ["K / D / A", p.k + " / " + p.d + " / " + p.a],
        /* label from the dictionary: this is (K+A)/D, and calling it K/D was
           the defect two verifiers independently caught in the extractor */
        [D.dict.kda.sh, fmtKey("kda", p.kda)],
      ].forEach(function (pair) {
        var st = el("div", "stat");
        st.appendChild(el("span", "stat-k", pair[0]));
        st.appendChild(el("span", "stat-v", pair[1]));
        line.appendChild(st);
      });
      card.appendChild(line);
      card.appendChild(renderWaterfall(pid));
      host.appendChild(card);
    });

    /* the standing caption is shipped by the release, not written here */
    var note = el("div", "verdict-note");
    var lead = el("p");
    lead.appendChild(el("strong", null, D.meta.gate.standing_caption));
    note.appendChild(lead);

    var c = D.overall.contrast;
    var duo = D.overall.duo;
    var p2 = el("p");
    p2.innerHTML =
      "The paired difference is <b>" + signed(c.r100.v, 3) + "</b> per 100 rounds, interval " +
      signed(c.r100.lo, 2) + " to " + signed(c.r100.hi, 2) + " — " + c.verdict.toLowerCase() +
      " They are teammates in all " + D.meta.cohort.matches +
      " matches and share one scoreline, so a versus frame is structurally wrong here.";
    note.appendChild(p2);

    var p3 = el("p");
    p3.innerHTML =
      "The one player-facing estimand whose interval excludes zero is the pair together: <b>" +
      signed(duo.r100.v, 3) + "</b> per 100, interval " + signed(duo.r100.lo, 2) + " to " +
      signed(duo.r100.hi, 2) + ". That sign is method-sensitive — under the basic bootstrap the " +
      "same quantity runs " + signed(duo.r100_basic.lo, 2) + " to " + signed(duo.r100_basic.hi, 2) +
      ", which includes zero. Read it as fragile, not settled.";
    note.appendChild(p3);
    note.appendChild(renderScenarios());
    host.appendChild(note);
  }

  /* ---------- match table ---------- */
  var matchSort = { key: "seq", dir: -1 };
  /* one shared magnitude domain for the RWPA columns — rule 7 */
  var MATCH_MAG = (function () {
    var mx = 0;
    D.matches.forEach(function (m) {
      PLAYERS.forEach(function (pid) { mx = Math.max(mx, Math.abs(m.p[pid].rw)); });
    });
    return mx || 1;
  })();

  /* Metric-major, not player-major. The previous layout pushed four columns per
     player in sequence, which put the two numbers a reader most wants to compare
     three columns and ~390px apart. Grouping by metric makes that comparison a
     single short saccade, and the two player hues then mark the two columns
     INSIDE each pair rather than separating them.

     Action and /100 are gone from this table. Action correlates r = 0.995 with
     RWPA at match level and they are identical to 2dp on most matches — two
     columns saying one thing. /100 was an em dash on 14 of 34 cells because of
     the (correct) r100_ok suppression, and where it did render it correlated
     0.99 with the RWPA beside it, because within one match the denominator is
     nearly constant. Per-100 earns its place at cohort level, where the
     denominators genuinely differ, and it is already on the verdict card. */
  var MATCH_COLS = [
    { k: "det", lbl: "Date", cls: "l", get: function (m) { return m.det; } },
    { k: "map", lbl: "Map", cls: "l", get: function (m) { return m.map; } },
    { k: "sf", lbl: "Score", get: function (m) { return m.sf - m.sa; }, cell: scoreCell },
    { k: "rn", lbl: "Rounds", get: function (m) { return m.rn; },
      cell: function (m) {
        var e = el("span", m.el < m.rn ? "dim" : null, m.el + "/" + m.rn);
        if (m.el < m.rn) e.title = (m.rn - m.el) + " rounds not measured";
        return e;
      } },
  ];
  var MATCH_GROUPS = [{ lbl: "", span: 4 }];

  [
    { key: "kda", lbl: "K / D / A",
      get: function (m, pid) { return m.p[pid].kda; },
      cell: function (m, pid) {
        var q = m.p[pid];
        var e = el("span", null, q.k + "/" + q.d + "/" + q.a);
        e.title = D.dict.kda.lbl + " " + fmtKey("kda", q.kda) + " — " + D.dict.kda.def;
        return e;
      } },
    { key: "rw", lbl: "RWPA", mag: true,
      get: function (m, pid) { return m.p[pid].rw; },
      cell: function (m, pid) { return el("span", signCls(m.p[pid].rw), signed(m.p[pid].rw, 3)); } },
  ].forEach(function (g) {
    MATCH_GROUPS.push({ lbl: g.lbl, span: 2 });
    PLAYERS.forEach(function (pid) {
      MATCH_COLS.push({
        k: pid + "_" + g.key, grp: pid, mag: g.mag,
        lbl: SHORT[pid] === "MartinLutherKing" ? "Martin" : "SN0RLAX",
        get: function (m) { return g.get(m, pid); },
        cell: function (m) { return g.cell(m, pid); },
      });
    });
  });

  function scoreCell(m) {
    var w = el("span");
    w.appendChild(el("span", null, m.sf + "–" + m.sa + " "));
    w.appendChild(el("span", "chip " + (m.o === "W" ? "w" : m.o === "L" ? "l" : ""), m.o));
    return w;
  }

  /* a magnitude bar sharing one scale across the column, drawn from a zero rule.
     Direction carries the sign; a negative bar is hollowed rather than recoloured. */
  function rwpaCell(v, pid, scale) {
    var wrap = el("span");
    wrap.appendChild(el("span", signCls(v), signed(v, 3)));
    var bar = el("span", "bar");
    var i = el("i", v < 0 ? "down" : null);
    var frac = Math.min(1, Math.abs(v) / scale) * 50;
    if (v >= 0) { i.style.left = "50%"; i.style.width = frac + "%"; }
    else { i.style.right = "50%"; i.style.width = frac + "%"; }
    bar.appendChild(i);
    wrap.appendChild(bar);
    return wrap;
  }

  function renderMatchTable() {
    var table = document.querySelector("[data-match-table]");
    Array.prototype.slice.call(table.querySelectorAll("thead,tbody")).forEach(function (n) { n.remove(); });

    var thead = el("thead");
    var grpRow = el("tr", "grouprow");
    MATCH_GROUPS.forEach(function (g, i) {
      var th = el("th", i === 0 ? "l" : null, g.lbl);
      th.colSpan = g.span;
      grpRow.appendChild(th);
    });
    thead.appendChild(grpRow);

    var colRow = el("tr", "colrow");
    MATCH_COLS.forEach(function (c) {
      var th = el("th", (c.cls || "") + (c.grp ? " g-" + c.grp : ""));
      var btn = el("span", null, c.lbl + (matchSort.key === c.k ? (matchSort.dir > 0 ? " ▲" : " ▼") : ""));
      th.appendChild(btn);
      th.setAttribute("role", "button");
      th.setAttribute("tabindex", "0");
      th.style.cursor = "pointer";
      var doSort = function () {
        matchSort.dir = matchSort.key === c.k ? -matchSort.dir : -1;
        matchSort.key = c.k;
        renderMatchTable();
      };
      th.addEventListener("click", doSort);
      th.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); doSort(); } });
      colRow.appendChild(th);
    });
    thead.appendChild(colRow);
    table.appendChild(thead);

    var col = MATCH_COLS.filter(function (c) { return c.k === matchSort.key; })[0];
    var rows = D.matches.slice();
    if (col) {
      rows.sort(function (a, b) {
        var av = col.get(a), bv = col.get(b);
        if (av === null) return 1;
        if (bv === null) return -1;
        if (typeof av === "string") return av.localeCompare(bv) * matchSort.dir;
        return (av - bv) * matchSort.dir;
      });
    } else {
      rows.sort(function (a, b) { return (b.seq - a.seq); });
    }

    var tbody = el("tbody");
    rows.forEach(function (m) {
      var tr = el("tr", "clickable");
      tr.setAttribute("tabindex", "0");
      tr.setAttribute("role", "link");
      tr.setAttribute("aria-label", m.map + " " + m.det + " " + m.res + " — open round ledger");
      MATCH_COLS.forEach(function (c) {
        var td = el("td", (c.cls || "") + (c.grp ? " " + c.grp + "-cell" : "") + (c.mag ? " mag" : ""));
        if (c.cell) td.appendChild(c.cell(m));
        else td.textContent = c.get(m);
        if (c.mag) {
          var v = c.get(m), frac = Math.min(1, Math.abs(v) / MATCH_MAG) * 50;
          td.style.setProperty("--mag-w", frac + "%");
          td.style.setProperty("--mag-l", v >= 0 ? "50%" : (50 - frac) + "%");
          td.style.setProperty("--mag-c", "var(--" + (v >= 0 ? "pos" : "neg") + ")");
        }
        tr.appendChild(td);
      });
      var go = function () { location.hash = "#/m/" + m.id; };
      tr.addEventListener("click", go);
      tr.addEventListener("keydown", function (e) { if (e.key === "Enter") go(); });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    syncStickyOffset(table);
  }
  function spanTh(text, span, cls) {
    var th = el("th", cls, text);
    th.colSpan = span;
    return th;
  }

  /* The second header row sticks below the first, so it needs the first row's
     real height — which depends on the font that actually loaded. Measure it
     rather than guess. */
  function syncStickyOffset(table) {
    var g = table.querySelector("thead tr.grouprow");
    if (g) table.style.setProperty("--grouph", Math.round(g.getBoundingClientRect().height) + "px");
  }

  /* ---------- beyond the headline ---------- */
  /* Everything the release built that is not the headline ledger. It is here
     because it is the interesting part for two people reading about their own
     games — and it is visually demoted, tier-flagged and caveat-marked because
     the release is explicit that none of it ranks anybody and none of it adds
     to RWPA. Blocks are ordered by how directly they describe the pair. */
  function panel(title, note) {
    var p = el("div", "layer");
    p.appendChild(el("h3", null, title));
    if (note) p.appendChild(el("p", "note", note));
    return p;
  }

  function miniTable(headers, rows) {
    var wrap = el("div", "table-wrap");
    var t = el("table");
    var thead = el("thead");
    var hr = el("tr", "colrow");
    headers.forEach(function (h, i) {
      var th = el("th", i === 0 ? "l" : null);
      if (h && h.nodeType) th.appendChild(h);
      else th.textContent = h;
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    t.appendChild(thead);
    var tb = el("tbody");
    rows.forEach(function (r) {
      var tr = el("tr");
      r.forEach(function (c, i) {
        var td = el("td", i === 0 ? "l" : null);
        if (c && c.nodeType) td.appendChild(c);
        else td.textContent = c;
        tr.appendChild(td);
      });
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    wrap.appendChild(t);
    return wrap;
  }

  function withFlags(text, dictKey, cavIds) {
    var meta = D.dict[dictKey];
    var span = el("span");
    /* the payload ships a short label per metric; use it so a column heading
       cannot drift away from the definition the marker explains */
    var label = el("span", null, text || (meta && meta.sh) || dictKey);
    if (meta) label.title = meta.lbl + " — " + meta.def + "\n\nSource: " + meta.src;
    span.appendChild(label);
    var tf = tierFlag(dictKey);
    if (tf) span.appendChild(tf);
    var cm = caveatMark(cavIds || (meta && meta.cav));
    if (cm) span.appendChild(cm);
    return span;
  }

  var CTRL = { neither: "Neither of us", exactly_one: "One of us", both: "Both of us" };
  var OPEN_SRC = { m: "MartinLutherKing", s: "SN0RLAX", T: "A teammate", O: "An opponent" };

  function renderLayers() {
    var host = document.querySelector("[data-layers]");
    if (!host) return;
    host.innerHTML = "";
    var o = D.overall;

    /* --- the pair --- */
    var a = panel("Rounds where we were both doing something",
      "Action-positive means the player's action RWPA was above zero that round. " +
      D.meta.cav.c_mechanical.b);
    a.appendChild(miniTable(
      ["Action-positive", "Rounds", "Won", withFlags("Round win %", "wr")],
      o.control.map(function (c) {
        return [CTRL[c.cat] || c.cat, c.rounds, c.wins, fmtKey("wr", c.wr)];
      })));
    host.appendChild(a);

    var b = panel("Who took the opening duel", "Round win rate by which side drew first blood.");
    b.appendChild(miniTable(
      ["First blood", "Rounds", "Won", withFlags("Round win %", "wr")],
      o.opening.map(function (c) {
        var lbl = OPEN_SRC[c.src] || c.src;
        var cell = c.rounds < D.meta.gate.min_elig_rounds_for_rate
          ? withFlags(fmtKey("wr", c.wr), "wr", ["c_small_n"])
          : fmtKey("wr", c.wr);
        return [lbl, c.rounds, c.wins, cell];
      })));
    host.appendChild(b);

    var c = panel("Trading each other",
      "A direct trade is a kill on the player who just killed your teammate, inside " +
      (D.meta.trade_window_ms / 1000) + " seconds.");
    c.appendChild(miniTable(
      ["Direction", withFlags("Direct", "trade_link"), "Broad response", "Median gap", "Share of their traded deaths"],
      o.trade.map(function (t) {
        return [
          SHORT[t.from] + " trades " + SHORT[t.to],
          t.direct, t.broad,
          (t.med_ms / 1000).toFixed(2) + "s",
          fmtSpec(D.meta.fmt.pct1, t.share_of_targets_direct_traded_deaths),
        ];
      })));
    host.appendChild(c);

    /* --- per player, still not a ranking --- */
    var d = panel("Floor and ceiling", "Match-level distribution of RWPA per 100 rounds across the 17 matches.");
    d.appendChild(miniTable(
      ["", withFlags("Floor", "cons_floor"), withFlags("Ceiling", "cons_ceil"),
        withFlags("Downside", "cons_dsd"), withFlags("Carry rate", "cons_carry")],
      PLAYERS.map(function (pid) {
        var m = o.consist[pid].match;
        return [SHORT[pid], signed(m.floor.v, 2), signed(m.ceil.v, 2),
          m.dsd.v.toFixed(2), fmtKey("cons_carry", m.carry.v)];
      })));
    host.appendChild(d);

    /* The "Other model layers" row is gone. It carried match WPA, lobby-adjusted
       RWPA, future economy, clutch conversion and traded-death rate side by side
       — five metrics in five different units (expected match points, RWPA per
       100, next-round win probability per transition, share of clean
       opportunities, share of eligible deaths), with abbreviated headers, no
       units printed and no shared denominator. Nothing in that row could be
       compared with anything else in it, including by the two people it was
       about. Each of those metrics either earns its own block with its unit
       stated, or it does not belong on the page. */

    /* --- the negative result, shown rather than dropped --- */
    var r = el("div", "layer rejected");
    r.appendChild(el("h3", null, "Adjusted round impact — rejected"));
    var rp = el("p", "note");
    rp.innerHTML = "<strong>" + D.meta.tier.r.lbl + ".</strong> " + o.ari.msg +
      " Status <code>" + o.ari.status + "</code>, pair verdict <code>" + o.ari.pair_status +
      "</code>. No values are shown because none are identified. " + D.meta.cav.c_rejected.b;
    r.appendChild(rp);
    host.appendChild(r);
  }

  function renderProvenance() {
    var f = document.querySelector("[data-provenance]");
    f.innerHTML =
      "Built from the immutable release <code>" + D.meta.release + "</code>, manifest SHA-256 <code>" +
      D.meta.manifest_sha256 + "</code>, on " + D.meta.built_at.slice(0, 10) + ". " +
      "Every number here is reproducible with <code>python3 -m valorant_impact.dashboard_data</code>. " +
      "Of " + D.overall.registry.rows + " rows in the evidence registry, " +
      D.overall.registry.interval_supported + " carry an interval and " +
      D.overall.registry.player_facing_supported + " are player-facing and supported.";
  }

  /* ============================ MATCH VIEW ============================ */

  var currentMatch = null;
  var openRound = null;

  function matchById(id) {
    return D.matches.filter(function (m) { return m.id === id; })[0];
  }

  function renderMatch(m) {
    currentMatch = m;
    openRound = null;
    var host = document.querySelector("[data-match-body]");
    host.innerHTML = "";

    var head = el("div", "match-head");
    var left = el("div");
    left.appendChild(el("p", "eyebrow", "Match " + m.seq + " of " + D.matches.length + " · " + m.det));
    left.appendChild(el("h1", null, m.map));
    head.appendChild(left);

    var score = el("div");
    var sc = el("div", "match-score", m.sf + " – " + m.sa);
    score.appendChild(sc);
    var facts = el("div", "match-facts");
    facts.appendChild(el("span", null, m.o === "W" ? "Win" : m.o === "L" ? "Loss" : "Draw"));
    facts.appendChild(el("span", null, m.rn + " rounds"));
    facts.appendChild(el("span", null, m.el + " measured"));
    if (m.dur) facts.appendChild(el("span", null, fmtSpec({ kind: "duration_ms" }, m.dur)));
    score.appendChild(facts);
    head.appendChild(score);
    host.appendChild(head);

    if (m.el < m.rn) {
      var warn = el("p", "note");
      /* who was inactive comes from the payload's own legend — never from the
         anonymised puuid, which must not reach the page */
      var xw = {};
      m.rs.forEach(function (r) { if (!r.el) xw[r.xw] = (xw[r.xw] || 0) + 1; });
      var who = Object.keys(xw).map(function (k) {
        return xw[k] + " with " + (D.meta.xw[k] || k) + " inactive";
      }).join(", ");
      warn.innerHTML = "<strong>" + (m.rn - m.el) + " of " + m.rn +
        " rounds are not measured</strong> — " + who +
        ". They still appear below with their box score, and no RWPA.";
      host.appendChild(warn);
    }

    /* per-player summary */
    var cards = el("div", "verdict");
    PLAYERS.forEach(function (pid) {
      var p = m.p[pid];
      var card = el("div", "card " + pid);
      card.appendChild(el("h3", null, SHORT[pid] + " · " + p.ag));
      card.appendChild(el("span", "big " + signCls(p.rw), signed(p.rw, 3)));
      card.appendChild(el("span", "big-sub", p.r100_ok
        ? signed(p.r100, 2) + " per 100 rounds"
        : "rate suppressed — under " + D.meta.gate.min_elig_rounds_for_rate + " eligible rounds"));
      var line = el("div", "statline");
      [
        ["K / D / A", p.k + " / " + p.d + " / " + p.a],
        ["ADR", p.adr.toFixed(1)],
        ["ACS", p.acs.toFixed(1)],
        ["Action", signed(p.ra, 3)],
        ["Clock", signed(p.rc, 3)],
        ["Act tier", p.tier],
      ].forEach(function (pair) {
        var st = el("div", "stat");
        st.appendChild(el("span", "stat-k", pair[0]));
        st.appendChild(el("span", "stat-v", pair[1]));
        line.appendChild(st);
      });
      card.appendChild(line);
      cards.appendChild(card);
    });
    host.appendChild(cards);

    /* the strip */
    var strip = el("div", "strip");
    var fig = svgEl("svg", { class: "strip-figure", "data-strip": "", role: "img" });
    var ttl = svgEl("title", {});
    ttl.textContent = "Round-by-round RWPA. " + SHORT.m + " above the axis, " + SHORT.s + " below.";
    fig.appendChild(ttl);
    strip.appendChild(fig);
    var legend = el("p", "walk-legend");
    legend.innerHTML =
      '<span><i class="swatch m"></i>' + SHORT.m + "</span>" +
      '<span><i class="swatch s"></i>' + SHORT.s + "</span>" +
      '<span class="dim">Each player has their own zero line. Bars below it lost the team ' +
      "probability. Hatched columns were not measured. Click a column to open that round.</span>";
    strip.appendChild(legend);
    host.appendChild(strip);

    /* round ledger */
    var sh = el("div", "section-head");
    sh.appendChild(el("h2", null, "Rounds"));
    sh.appendChild(el("p", "note", "Select a round for the full credit breakdown."));
    host.appendChild(sh);

    /* Putting both players' RWPA side by side on a single round is the one place
       this page could quietly become a scoreboard. A single round is n=1 on a
       quantity whose 341-round interval already spans zero, so the columns are
       adjacent, never adjudicated — no highlight, no arrow, no winner. Say so
       once, in the release's own words, right above the table. */
    var noRank = el("p", "note");
    noRank.textContent = "Columns sit side by side; a single round is one observation on a " +
      "quantity whose 341-round interval already spans zero.";
    host.appendChild(noRank);

    var wrap = el("div", "table-wrap");
    var table = el("table");
    table.setAttribute("data-round-table", "");
    wrap.appendChild(table);
    host.appendChild(wrap);

    var sheetHost = el("div", "sheet-host");
    sheetHost.id = "round-sheet";
    sheetHost.setAttribute("data-round-sheet", "");
    sheetHost.setAttribute("aria-live", "polite");
    host.appendChild(sheetHost);

    /* prev / next */
    var nav = el("div", "match-nav");
    var prev = el("button", null, "← Previous match");
    var next = el("button", null, "Next match →");
    var idx = D.matches.indexOf(m);
    prev.disabled = idx <= 0;
    next.disabled = idx >= D.matches.length - 1;
    prev.addEventListener("click", function () { location.hash = "#/m/" + D.matches[idx - 1].id; });
    next.addEventListener("click", function () { location.hash = "#/m/" + D.matches[idx + 1].id; });
    nav.appendChild(prev); nav.appendChild(next);
    host.appendChild(nav);

    renderRounds(m, table);
    renderStrip(m);
  }

  /* Enum legends come from the payload. Two of these codes collide across
     fields — "d" is defense in `sd` but disadvantage in `ec`, "a" is attack in
     `sd` but advantage in `ec` — which is exactly the kind of thing a hardcoded
     lookup in this file gets wrong once and never gets caught. */
  function code(field, v, short) {
    var map = D.meta.code[field] || {};
    var full = map[v] || v;
    if (!short) return full;
    /* Table columns are narrow, so the long form goes in the title. A word-like
       token ("timer_expired") prettifies better than the sentence it maps to
       truncates ("All opponents eliminated" -> "All opponents"); a one-letter
       token ("w", "a", "d") carries nothing, so trim the sentence instead. */
    if (String(v).length > 2) {
      var t = String(v).replace(/_/g, " ");
      return t.charAt(0).toUpperCase() + t.slice(1);
    }
    return full.split(" (")[0].split(" ").slice(0, 2).join(" ");
  }
  var SIDE = D.meta.code.sd;
  var TERM = D.meta.code.tr;

  /* r.sf/r.sa are the running score BEFORE the round. Printing that made round 1
     read "0-0" and round 2 carry round 1's result, so the ledger looked like it
     started at round 2 — which is exactly how it was reported. A scoreboard
     shows the score once the round is over, so that is what this returns. */
  function scoreAfter(r) {
    return [r.sf + (r.w ? 1 : 0), r.sa + (r.w ? 0 : 1)];
  }

  function renderRounds(m, table) {
    table.innerHTML = "";
    var maxAbs = 0;
    m.rs.forEach(function (r) {
      PLAYERS.forEach(function (pid) {
        var pr = r.p[pid];
        if (pr && typeof pr.rw === "number") maxAbs = Math.max(maxAbs, Math.abs(pr.rw));
      });
    });
    maxAbs = maxAbs || 1;

    var thead = el("thead");
    var grp = el("tr", "grouprow");
    grp.appendChild(spanTh("", 6, "l"));
    PLAYERS.forEach(function (pid) {
      var th = el("th", "g-" + pid, SHORT[pid]);
      th.colSpan = 3;
      grp.appendChild(th);
    });
    thead.appendChild(grp);

    /* Clock is deliberately not a column here: it is ±0.01 on most rounds and
       RWPA − Action recovers it exactly. The full split is in the row detail. */
    var cols = ["#", "Side", "Result", "Ended", "Econ", "Opening"];
    PLAYERS.forEach(function () { cols.push("K/D/A", "Action", "RWPA"); });
    var colRow = el("tr", "colrow");
    cols.forEach(function (c, i) { colRow.appendChild(el("th", i < 6 && i !== 0 ? "l" : null, c)); });
    thead.appendChild(colRow);
    table.appendChild(thead);

    var tbody = el("tbody");
    m.rs.forEach(function (r) {
      var tr = el("tr", "clickable" + (r.el ? "" : " excluded"));
      tr.setAttribute("tabindex", "0");

      var nCell = el("td", null);
      nCell.textContent = r.n + (r.pi ? " ·P" : "") + (r.ot ? " ·OT" : "");
      tr.appendChild(nCell);

      var side = el("td", "l");
      side.appendChild(el("span", "chip " + (r.sd === "a" ? "atk" : "def"), SIDE[r.sd]));
      tr.appendChild(side);


      var res = el("td", "l");
      res.appendChild(el("span", "chip " + (r.w ? "w" : "l"), r.w ? "Won" : "Lost"));
      res.appendChild(el("span", "dim num", " " + scoreAfter(r).join("–")));
      tr.appendChild(res);

      var term = el("td", "l dim", code("tr", r.tr, true));
      term.title = code("tr", r.tr);
      tr.appendChild(term);

      var econ = el("td", "l dim", code("ec", r.ec, true));
      econ.title = code("ec", r.ec);
      tr.appendChild(econ);

      var open = el("td", "l dim", r.os ? code("os", r.os) : "—");
      tr.appendChild(open);

      PLAYERS.forEach(function (pid) {
        var pr = r.p[pid] || {};
        var kda = el("td", pid + "-cell");
        kda.textContent = (pr.k || 0) + "/" + (pr.d || 0) + "/" + (pr.a || 0);
        tr.appendChild(kda);

        if (!r.el || typeof pr.rw !== "number") {
          ["ra", "rw"].forEach(function () {
            var td = el("td", pid + "-cell dim", "—");
            td.title = D.meta.cav.c_not_measured.t + " — " + D.meta.cav.c_not_measured.b;
            tr.appendChild(td);
          });
        } else {
          var a = el("td", pid + "-cell " + signCls(pr.ra), signed(pr.ra, 3));
          var w = el("td", pid + "-cell");
          w.appendChild(rwpaCell(pr.rw, pid, maxAbs));
          tr.appendChild(a); tr.appendChild(w);
        }
      });

      tr.setAttribute("aria-expanded", "false");
      tr.setAttribute("aria-controls", "round-sheet");
      var toggle = function () { toggleRound(m, r, tr, tbody); };
      tr.addEventListener("click", toggle);
      tr.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
      });
      tr.setAttribute("data-round", r.i);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    syncStickyOffset(table);
  }

  /* ---------- the round sheet ---------- */
  /* THE ROW SET IS THE UNION OVER BOTH PLAYERS, NEVER PER-PLAYER.
     If either player has a value, the row renders for both.

     Its predecessor built `rows` inside PLAYERS.forEach with `if (pr.pl)`,
     `if (pr.df)`, `if (pr.oos)` gating pushes per player. The two lists then
     diverged in length on 223 of 376 rounds, so line N on the left was not
     line N on the right. The panel was not hard to compare — it was not
     comparable. Everything else here is secondary to that rule. */

  function sheetRow(cls, label, dictKey, cells) {
    var tr = el("tr", cls || null);
    var td = el("td", "metric");
    td.appendChild(el("span", null, label));
    if (dictKey && D.dict[dictKey]) td.appendChild(infoButton(dictKey));
    tr.appendChild(td);
    cells.forEach(function (c) { tr.appendChild(c); });
    return tr;
  }

  /* A real button, not a title= attribute: native tooltips do not exist on
     touch and never appear on keyboard focus, which hid ~19 definitions per
     round on a page whose stated point is shipping the dictionary with the
     numbers. */
  function infoButton(dictKey) {
    var meta = D.dict[dictKey];
    var b = el("button", "info", "?");
    b.type = "button";
    b.setAttribute("aria-expanded", "false");
    b.setAttribute("aria-label", "What is " + meta.lbl + "?");
    b.addEventListener("click", function (ev) {
      ev.stopPropagation();
      var open = b.getAttribute("aria-expanded") === "true";
      b.setAttribute("aria-expanded", open ? "false" : "true");
      var cell = b.parentNode;
      var existing = cell.querySelector(".def");
      if (existing) { existing.remove(); return; }
      cell.appendChild(el("p", "def", meta.lbl + " — " + meta.def));
    });
    return b;
  }

  function valueCell(v, opts) {
    var td = el("td", "val");
    if (v === null || v === undefined) {
      td.appendChild(el("span", "v dim", "—"));
      return td;
    }
    var txt = opts.fmtKey ? fmtKey(opts.fmtKey, v) : fmtSpec(opts.spec, v);
    td.appendChild(el("span", "v " + (opts.signed ? signCls(v) : ""), txt));
    if (opts.scale) {
      var track = el("span", "track" + (opts.signed ? " signed" : ""));
      var i = el("i", opts.signed ? signCls(v) : "plain");
      var frac = Math.min(1, Math.abs(v) / opts.scale);
      if (opts.signed) {
        var half = frac * 50;
        if (v >= 0) { i.style.left = "50%"; i.style.width = half + "%"; }
        else { i.style.right = "50%"; i.style.width = half + "%"; }
      } else {
        i.style.left = "0";
        i.style.width = (frac * 100) + "%";
        if (Math.abs(v) > opts.scale) i.className += " over";
      }
      if (v !== 0) track.appendChild(i);
      td.appendChild(track);
    }
    return td;
  }

  function anyNonZero(r, key) {
    return PLAYERS.some(function (pid) {
      var pr = r.p[pid] || {};
      return typeof pr[key] === "number" && pr[key] !== 0;
    });
  }

  function buildSheet(m, r) {
    var measured = PLAYERS.every(function (pid) {
      return r.p[pid] && typeof r.p[pid].rw === "number";
    });
    var table = el("table", "sheet");

    var cap = el("caption");
    cap.innerHTML = "<b>Round " + r.n + "</b> · " + code("tr", r.tr).toLowerCase() +
      " at " + (r.tt / 1000).toFixed(1) + "s · loadout " + r.lk.toLocaleString() +
      " against " + r.lko.toLocaleString() +
      ' · <span class="lab">' + D.meta.tier.d.lbl + " · round grain</span>";
    table.appendChild(cap);

    var thead = el("thead");
    var hr = el("tr");
    hr.appendChild(el("th", null, ""));
    PLAYERS.forEach(function (pid) {
      var th = el("th", "p-" + pid, SHORT[pid]);
      th.scope = "col";
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    /* ---- band 1: probability ---- */
    var tb = el("tbody");
    if (measured) {
      var axisMax = 0;
      PLAYERS.forEach(function (pid) {
        ["kc", "dd", "pl", "df", "ra", "rc", "rw"].forEach(function (k) {
          var v = r.p[pid][k];
          if (typeof v === "number") axisMax = Math.max(axisMax, Math.abs(v));
        });
      });
      axisMax = Math.max(axisMax, 0.05);
      tb.appendChild(band("Probability", "signed · shared axis ±" + axisMax.toFixed(2) +
        " · green + / red −"));

      var sgn = function (k) {
        return function (pid) {
          return valueCell(r.p[pid][k], { spec: { dec: 4, sign: true }, signed: true, scale: axisMax });
        };
      };
      tb.appendChild(sheetRow(null, "Kill credit", "kc_r", PLAYERS.map(sgn("kc"))));
      tb.appendChild(sheetRow(null, deathLabel(r), "dd_r", PLAYERS.map(sgn("dd"))));
      if (anyNonZero(r, "pl")) tb.appendChild(sheetRow(null, "Plant credit", "pl_r", PLAYERS.map(sgn("pl"))));
      if (anyNonZero(r, "df")) tb.appendChild(sheetRow(null, "Defuse credit", "df_r", PLAYERS.map(sgn("df"))));
      tb.appendChild(sheetRow("rule-sum", "Action", "ra_r", PLAYERS.map(sgn("ra"))));
      tb.appendChild(sheetRow(null, "Clock share", "rc_r", PLAYERS.map(sgn("rc"))));
      tb.appendChild(sheetRow("rule-total total", "Round RWPA", "rw_r", PLAYERS.map(sgn("rw"))));
      if (PLAYERS.some(function (pid) { return r.p[pid].oos; })) {
        tb.appendChild(sheetRow("aside", "Out of support — not in the total", "oos_r",
          PLAYERS.map(function (pid) {
            var o = r.p[pid].oos;
            return valueCell(o ? o[1] : 0, { spec: { dec: 4, sign: true }, signed: true });
          })));
      }
    } else {
      tb.appendChild(band("Probability", "not measured"));
      var tr = el("tr");
      var td = el("td", "notmeasured");
      td.colSpan = 3;
      td.innerHTML = "— <b>" + (r.xt || "Round not measured.") + "</b> " +
        D.meta.cav.c_not_measured.b + " Gate <code>" + r.xr + "</code>: " +
        (D.meta.xr[r.xr] || r.xr) + ".";
      tr.appendChild(td);
      tb.appendChild(tr);
    }
    table.appendChild(tb);

    /* ---- band 2: combat and economy ---- */
    var tb2 = el("tbody");
    tb2.appendChild(band("Combat & economy", "unsigned · bars scaled to the corpus 95th percentile"));
    tb2.appendChild(sheetRow(null, "Kills / deaths / assists", "pr_k", PLAYERS.map(function (pid) {
      var pr = r.p[pid];
      var td = el("td", "val");
      td.appendChild(el("span", "v", pr.k + " / " + pr.d + " / " + pr.a));
      return td;
    })));
    if (PLAYERS.some(function (pid) { var q = r.p[pid]; return q.ak !== q.k || q.ad !== q.d; })) {
      tb2.appendChild(sheetRow(null, "Analysis kills / deaths", "pr_ak", PLAYERS.map(function (pid) {
        var pr = r.p[pid];
        var td = el("td", "val");
        td.appendChild(el("span", "v", pr.ak + " / " + pr.ad));
        return td;
      })));
    }
    tb2.appendChild(sheetRow(null, "Damage", "pr_dmg", PLAYERS.map(function (pid) {
      return valueCell(r.p[pid].dmg, { spec: { dec: 0, group: true }, scale: P95.dmg });
    })));
    tb2.appendChild(sheetRow(null, "Loadout value", "pr_lv", PLAYERS.map(function (pid) {
      return valueCell(r.p[pid].lv, { spec: { dec: 0, group: true }, scale: P95.lv });
    })));
    tb2.appendChild(sheetRow(null, "Credits left", "pr_cr", PLAYERS.map(function (pid) {
      return valueCell(r.p[pid].cr, { spec: { dec: 0, group: true }, scale: P95.cr });
    })));
    tb2.appendChild(sheetRow(null, "Weapon", "pr_wp", PLAYERS.map(function (pid) {
      var pr = r.p[pid];
      var td = el("td", "val");
      td.appendChild(el("span", "v", pr.wp ? (pr.wp + (pr.ar ? " · " + pr.ar.replace(" Armor", "") : "")) : "—"));
      return td;
    })));
    table.appendChild(tb2);

    /* ---- band 3: events ---- */
    var EVENTS = [
      ["ok", "Opening kill", "pr_ok"], ["od", "Opening death", "pr_od"],
      ["oa", "Opening assist", "pr_oa"], ["tk", "Trade kill", "pr_tk"],
      ["pt", "Plant", "pr_pt"], ["dz", "Defuse", "pr_dz"],
      ["mk", "Multikill", "pr_mk"], ["afk", "Flagged inactive", "pr_afk"],
    ].filter(function (e) {
      return PLAYERS.some(function (pid) { return r.p[pid][e[0]]; });
    });
    var hasClutch = PLAYERS.some(function (pid) { return r.p[pid].cl; });
    var tb3 = el("tbody");
    tb3.appendChild(band("Events", EVENTS.length || hasClutch ? "" : "none this round"));
    EVENTS.forEach(function (e) {
      tb3.appendChild(sheetRow(null, e[1], e[2], PLAYERS.map(function (pid) {
        var v = r.p[pid][e[0]];
        var td = el("td", "val");
        var bool = r.p[pid][e[0]] === true || D.meta.absent_means_false.indexOf(e[0]) >= 0;
        var txt = v === true ? "yes" : v ? String(v) : (bool ? "no" : "0");
        td.appendChild(el("span", "v " + (v ? "" : "dim"), txt));
        return td;
      })));
    });
    if (hasClutch) {
      tb3.appendChild(sheetRow(null, "Clutch", "cda10", PLAYERS.map(function (pid) {
        var c = r.p[pid].cl;
        var td = el("td", "val");
        td.appendChild(el("span", "v " + (c ? "" : "dim"),
          c ? c.lb + " · " + (c.cv ? "converted" : "lost") : "—"));
        return td;
      })));
    }
    table.appendChild(tb3);
    return { table: table, measured: measured };
  }

  function band(title, axis) {
    var tr = el("tr", "band");
    var th = el("th");
    th.colSpan = 3;
    th.scope = "rowgroup";
    th.appendChild(el("span", null, title));
    if (axis) th.appendChild(el("span", "axis", axis));
    return tr.appendChild(th), tr;
  }

  /* dx[].t covers every player-round containing a death, so the timestamp costs
     nothing and supplies the one piece of narrative the sheet otherwise lacks.
     Both players' times go on the shared row label — a per-player death clock
     column would be a sixth thing to read for a fact the round already implies. */
  function deathLabel(r) {
    var at = PLAYERS.map(function (pid) {
      var dx = r.p[pid].dx;
      return dx && dx.length ? SHORT[pid].slice(0, 1) + " " + (dx[0].t / 1000).toFixed(1) + "s" : null;
    }).filter(Boolean);
    return at.length ? "Death debit · died " + at.join(", ") : "Death debit";
  }

  /* The sheet renders BELOW the ledger, not as a nested <tr>. A table inside a
     colspan cell contributes its own min-content width to the parent's column
     sizing, which dragged the 1142px ledger out to 2250px and pushed both value
     columns off-screen. Taking it out of the table deletes that interaction
     rather than fighting it, and it stops a 15-row panel shoving the rest of
     the ledger down every time a round is opened. */
  function toggleRound(m, r, tr, tbody) {
    var host = document.querySelector("[data-round-sheet]");
    var same = host.getAttribute("data-open") === String(r.i);
    tbody.querySelectorAll("tr.is-open").forEach(function (x) {
      x.classList.remove("is-open");
      x.setAttribute("aria-expanded", "false");
    });
    host.innerHTML = "";
    if (same) { host.removeAttribute("data-open"); openRound = null; return; }

    host.setAttribute("data-open", String(r.i));
    openRound = r.i;
    tr.classList.add("is-open");
    tr.setAttribute("aria-expanded", "true");

    var td = host;
    var meta = el("p", "sheet-meta");
    meta.textContent = SIDE[r.sd] + " · " + (r.w ? "won" : "lost") + " " +
      scoreAfter(r).join("–") + " · " + code("ec", r.ec).toLowerCase() +
      (r.pi ? " · pistol round" : "") + (r.ot ? " · overtime" : "");
    td.appendChild(meta);

    var built = buildSheet(m, r);
    td.appendChild(built.table);

    if (built.measured) {
      var foot = el("p", "sheet-foot");
      foot.textContent = "Each credit is stored to four decimals, so a component can differ from " +
        "its own subtotal by 0.0001 — true of the four credits against Action on 66 of 682 " +
        "player-rounds, and of Action plus clock against the round total on 144. Match and cohort " +
        "totals come from the payload, never from re-summing these.";
      td.appendChild(foot);
    }
    host.scrollIntoView({ block: "nearest", behavior: prefersReduced() ? "auto" : "smooth" });
  }

  function prefersReduced() {
    return matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  /* ---------- the strip ---------- */
  /* Two stacked panels, one per player, each with its OWN zero line. The first
     draft mirrored them around a single shared axis, which meant a negative bar
     pointed into the other player's half and the two colours overlapped — the
     picture said "SN0RLAX did something here" when SN0RLAX had done nothing.
     Panel position carries the player; direction from that panel's own zero
     carries the sign. Neither channel has to do two jobs. */
  function renderStrip(m) {
    var fig = document.querySelector("[data-strip]");
    if (!fig) return;
    while (fig.childNodes.length > 1) fig.removeChild(fig.lastChild);

    var n = m.rs.length;
    var w = Math.max(320, Math.round(fig.clientWidth || fig.parentNode.clientWidth || 1000));
    var h = 210, padT = 10, padB = 20, gutter = w < 640 ? 42 : 54;
    var panelH = (h - padT - padB - 10) / 2;
    fig.setAttribute("viewBox", "0 0 " + w + " " + h);
    var plotW = w - gutter;
    var colW = plotW / n;

    var maxAbs = 0;
    m.rs.forEach(function (r) {
      PLAYERS.forEach(function (pid) {
        var pr = r.p[pid];
        if (pr && typeof pr.rw === "number") maxAbs = Math.max(maxAbs, Math.abs(pr.rw));
      });
    });
    maxAbs = maxAbs || 1;

    var axisY = { m: padT + panelH / 2, s: padT + panelH + 10 + panelH / 2 };
    var scale = function (v) { return (Math.abs(v) / maxAbs) * (panelH / 2 - 3); };

    var defs = svgEl("defs", {});
    var pat = svgEl("pattern", { id: "notmeasured", width: 5, height: 5,
      patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
    pat.appendChild(svgEl("line", { x1: 0, y1: 0, x2: 0, y2: 5, stroke: "var(--line)", "stroke-width": 2.4 }));
    defs.appendChild(pat);
    fig.appendChild(defs);

    var g = svgEl("g", {});

    PLAYERS.forEach(function (pid) {
      var lab = svgEl("text", { class: "strip-tick", x: gutter - 8, y: axisY[pid] + 3.5, "text-anchor": "end" });
      lab.textContent = SHORT[pid] === "MartinLutherKing" ? "Martin" : "SN0RLAX";
      lab.setAttribute("fill", "var(--" + (pid === "m" ? "martin" : "snorlax") + ")");
      g.appendChild(lab);
    });

    m.rs.forEach(function (r, i) {
      var cx = gutter + i * colW;
      var col = svgEl("g", { class: "strip-col" });
      col.appendChild(svgEl("rect", { class: "strip-hit", x: cx, y: padT, width: colW, height: h - padT - padB }));

      if (!r.el) {
        col.appendChild(svgEl("rect", { x: cx + colW * 0.14, y: padT,
          width: colW * 0.72, height: h - padT - padB, fill: "url(#notmeasured)", opacity: .8 }));
      }
      PLAYERS.forEach(function (pid) {
        var pr = r.p[pid];
        if (!r.el || !pr || typeof pr.rw !== "number") return;
        var len = scale(pr.rw);
        var y0 = axisY[pid];
        var y1 = y0 - (pr.rw >= 0 ? len : -len);
        col.appendChild(svgEl("rect", {
          class: "strip-bar " + pid + (pr.rw >= 0 ? "" : " out"),
          x: cx + colW * 0.2,
          y: Math.min(y0, y1),
          width: Math.max(1.5, colW * 0.6),
          height: Math.max(1, Math.abs(y1 - y0)),
        }));
      });

      col.addEventListener("click", function () {
        var tr = document.querySelector('tr[data-round="' + r.i + '"]');
        if (tr) { toggleRound(m, r, tr, tr.parentNode); tr.focus(); }
      });
      var t = svgEl("title", {});
      t.textContent = "Round " + r.n + " · " + (r.w ? "won" : "lost") +
        (r.el
          ? " · Martin " + signed(r.p.m.rw, 3) + " · SN0RLAX " + signed(r.p.s.rw, 3)
          : " · not measured (" + r.xr + ")");
      col.appendChild(t);
      g.appendChild(col);
    });

    PLAYERS.forEach(function (pid) {
      g.appendChild(svgEl("line", { class: "strip-axis", x1: gutter, x2: w, y1: axisY[pid], y2: axisY[pid] }));
    });

    m.rs.forEach(function (r, i) {
      if (r.n % 5 !== 0 && r.n !== 1) return;
      var t = svgEl("text", { class: "strip-tick", x: gutter + i * colW + colW / 2, y: h - 5, "text-anchor": "middle" });
      t.textContent = r.n;
      g.appendChild(t);
    });
    fig.appendChild(g);
  }

  /* ============================ ROUTING ============================ */

  function route() {
    var hash = location.hash || "#/";
    var mm = hash.match(/^#\/m\/(.+)$/);
    if (mm) {
      var m = matchById(mm[1]);
      if (m) {
        vCohort.hidden = true;
        vMatch.hidden = false;
        renderMatch(m);
        document.title = m.map + " " + m.det + " · RWPA";
        window.scrollTo(0, 0);
        return;
      }
    }
    vMatch.hidden = true;
    vCohort.hidden = false;
    currentMatch = null;
    document.title = "RWPA · MartinLutherKing & SN0RLAX";
    renderWalk();
  }

  document.querySelector("[data-back]").addEventListener("click", function () { location.hash = "#/"; });
  window.addEventListener("hashchange", route);

  /* both figures size their viewBox to the container, so a width change means a
     re-render rather than a rescale */
  var resizeTimer = null;
  window.addEventListener("resize", function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (currentMatch) renderStrip(currentMatch);
      else renderWalk();
    }, 120);
  });

  /* keyboard: j/k step through matches from anywhere */
  document.addEventListener("keydown", function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    if (e.key === "Escape" && currentMatch) { location.hash = "#/"; return; }
    if (!currentMatch) return;
    var i = D.matches.indexOf(currentMatch);
    if (e.key === "j" && i < D.matches.length - 1) location.hash = "#/m/" + D.matches[i + 1].id;
    if (e.key === "k" && i > 0) location.hash = "#/m/" + D.matches[i - 1].id;
  });

  /* ---------- boot ---------- */
  renderHeader();
  renderVerdict();
  renderMatchTable();
  renderLayers();
  renderProvenance();
  route();
})();
