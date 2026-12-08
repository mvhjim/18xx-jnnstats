/*!
 * 18xx-JNNstats — a live stats window for 18xx.games
 * Copyright (C) 2026 jimiste
 * https://github.com/mvhjim/18xx-jnnstats
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation, either version 3
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU General Public License for more details: <https://www.gnu.org/licenses/>.
 *
 * Runs on an 18xx.games game page (started from a bookmark). It replays the game with the
 * site's own rules engine (Opal) and draws a dashboard in a separate window, which follows the
 * game live (or checks every 10 seconds when live updates are not available). It only reads
 * public game data; it never makes moves or sends data anywhere.
 *
 * Map of this file, top to bottom:
 *   config        per-title settings (notes, rules of thumb, glyphs)
 *   helpers       Opal helpers: talking to the rules engine (Ruby compiled to JavaScript)
 *   extraction    replay the game and turn it into one plain data model (extract)
 *   rendering     charts, the board, the stock market, settings and privacy
 *   learning      glossary, your turn explained, learn this title, teaching moments, why
 *   pictures      more views of the game, progress vs friends, what-if
 *   live play     watch-outs, threat radar, turn pacing, Loans, shorts and takeovers
 *   render        the window itself, card by card (render)
 *   layout        groups, order and collapsed cards, layout codes
 *   API           JNN-API for other tools (library mode)
 *   window        opening the window and the live update loop
 */
(function () {
  'use strict';
  var VERSION = '0.39.0';
  // JNN-API: the version of the programming interface other tools (JNN-Engine) build on.
  // Minor = additions only; a new major means a change that can break them. See docs/API.md.
  var API_VERSION = '1.3';
  var LIBRARY = !!window.__jnnLibrary; // loaded by another tool: expose the API only, open no window
  var REFRESH_MS = 10000;
  var REPO_URL = 'https://github.com/mvhjim/18xx-jnnstats';

  // ---------- Per-title config ----------------------------------------------------------
  // Each title can override labels/metrics. 'default' applies to every game.
  // hooks: extraPlayerCols(g, p, h) -> [{label, value}], notes(g, h) -> [string], endGame(g, h) -> [{label,value,status}]
  var CONFIG = {
    default: {},
    '1862': {
      trainClass: { E: ['🔵', 'Express'], F: ['🟠', 'Freight'], L: ['🟢', 'Local'] },
      notes: function () {
        return [
          '1862: train variants (E/F/L) are chosen at purchase; each level is one train “type” below.',
          'Game ends when the bank breaks or the last train is bought (finish the current OR set).'
        ];
      }
    }
  };

  // Okabe-Ito: distinguishable with the common kinds of colour blindness
  var CB_COLORS = {
    light: ['#0072b2', '#e69f00', '#009e73', '#cc79a7', '#56b4e9', '#d55e00', '#8a7f00', '#000000'],
    dark: ['#3d9be0', '#e69f00', '#14b88a', '#d98cb5', '#56b4e9', '#ef6a1a', '#f0e442', '#e0e0e0']
  };
  // the player colours for the theme (the colour-blind set when that setting is on)
  function playerPal(dark) {
    return (lsGet('xxStats.cb') === '1' ? CB_COLORS : PLAYER_COLORS)[dark ? 'dark' : 'light'];
  }
  var PLAYER_COLORS = {
    light: ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'],
    dark: ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9', '#e66767']
  };

  // ---------- Opal helpers ----------------------------------------------------------------
  // first number in a text such as "$1,234", "£80" or "L.396" (the dot after L is not a decimal point)
  function numIn(t) {
    var q = String(t == null ? '' : t)
      .replace(/,/g, '')
      .match(/-?\d+(\.\d+)?/);
    return q ? parseFloat(q[0]) : 0;
  }
  // Opal helpers. The rules engine is Ruby compiled to JavaScript (Opal): nil is an object, methods start with $,
  // and every object answers every method name, so these ask carefully and give plain JavaScript values (text, true/false, numbers).
  function nil(o) {
    return o == null || (typeof Opal !== 'undefined' && o === Opal.nil);
  }
  function s(x) {
    return nil(x) ? '' : String(x);
  }
  function bool(x) {
    return x === true;
  }
  function num(x) {
    var n = Number(x);
    return isFinite(n) ? n : 0;
  }
  function rt(o, m) {
    try {
      return !nil(o) && o['$respond_to?'](m);
    } catch (e) {
      return false;
    }
  }
  function call(o, m, arg) {
    try {
      var v = rt(o, m) ? (arg === undefined ? o['$' + m]() : o['$' + m](arg)) : null;
      return nil(v) ? null : v;
    } catch (e) {
      return null;
    }
  }
  // text made safe to put inside HTML
  function esc(t) {
    return String(t).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  // ---------- Data extraction -------------------------------------------------------------
  function pageGameId() {
    var m = location.pathname.match(/\/game\/(\d+)/);
    return m ? m[1] : null;
  }
  // the number of the game this window follows
  function gameId() {
    return (window.__xxStats && window.__xxStats.gameId) || pageGameId();
  }

  // Replays the game and, at every point where the engine records player history (end of each round),
  // takes a snapshot of share prices, holdings, cash, minors and private companies.
  var SNAP = null;
  // the name of an engine object (player, company, train), or an empty string
  function nameOf(o) {
    return o && rt(o, 'name') ? s(o.$name()) : '';
  }
  // names of the companies that have a token on a tile
  function hexTokens(tl) {
    var out = [];
    try {
      tl.$cities().forEach(function (ct) {
        (ct.$tokens() || []).forEach(function (tk) {
          var cp = tk && !nil(tk) ? call(tk, 'corporation') : null;
          if (cp) out.push(s(cp.$name()));
        });
      });
    } catch (e) {}
    return out;
  }
  // what the game looks like right now (cash, values, prices, holdings, loans), kept once per round for the charts
  function takeSnapshot(g) {
    var rd = g.round,
      short = s(rd.$class().$short_name());
    var snap = {
      label: short + ' ' + s(g.$turn()) + (short === 'OR' ? '.' + s(call(rd, 'round_num')) : ''),
      prices: {},
      hold: {},
      cash: {},
      priv: {},
      value: {},
      minors: {},
      companies: {},
      corpCash: {},
      pos: {},
      loans: {}
    };
    var corps = g.$corporations();
    snap.bank = num(call(call(g, 'bank'), 'cash'));
    try {
      var lg0 = g.$log();
      snap.act = lg0.length ? num(call(lg0[lg0.length - 1], 'action_id')) : 0;
    } catch (e0a) {
      snap.act = 0;
    }
    try {
      var ph0 = call(g, 'phase');
      snap.phase = ph0 ? s(ph0.$name()) : '';
    } catch (e0) {
      snap.phase = '';
    }
    try {
      var hxo = {},
        hl2 = g.$hexes();
      for (var h2 = 0; h2 < hl2.length; h2++) {
        var tl2 = hl2[h2].$tile();
        hxo[s(hl2[h2].$id())] = [s(tl2.$color()), s(tl2.$name()), hexTokens(tl2)];
      }
      snap.hx = hxo;
    } catch (e00) {
      snap.hx = null;
    }
    snap.certLimit = num(call(g, 'cert_limit', g.$players()[0]) || call(g, 'cert_limit'));
    corps.forEach(function (c) {
      var sp = call(c, 'share_price');
      if (sp) {
        snap.prices[s(c.$name())] = num(call(sp, 'price'));
        var co = call(sp, 'coordinates');
        if (co && co.length) snap.pos[s(c.$name())] = [num(co[0]), num(co[1])];
      }
      snap.corpCash[s(c.$name())] = num(call(c, 'cash'));
      var ln0 = (call(c, 'loans') || []).length;
      if (ln0) snap.loans[s(c.$name())] = ln0;
    });
    g.$players().forEach(function (p) {
      var pn = s(p.$name()),
        h = {};
      snap.cash[pn] = num(p.$cash());
      snap.value[pn] = num(call(g, 'player_value', p));
      corps.forEach(function (c) {
        var sh = call(p, 'shares_of', c) || [];
        if (!sh.length) return;
        var pct = 0,
          val = 0,
          pres = false;
        sh.forEach(function (x) {
          pct += num(call(x, 'percent'));
          val += num(call(x, 'price'));
          if (bool(call(x, 'president'))) pres = true;
        });
        h[s(c.$name())] = { pct: pct, val: val, pres: pres };
      });
      snap.hold[pn] = h;
    });
    (call(g, 'minors') || []).forEach(function (m) {
      var oh = {};
      var ohash = call(m, 'operating_history');
      if (ohash)
        ohash.$to_a().forEach(function (kv) {
          var div = call(kv[1], 'dividend');
          oh['OR ' + s(kv[0][0]) + '.' + s(kv[0][1])] = {
            t: num(kv[0][0]),
            r: num(kv[0][1]),
            revenue: num(call(kv[1], 'revenue')),
            kind: div && rt(div, 'kind') ? s(div.$kind()) : div ? 'none' : ''
          };
        });
      snap.minors[s(m.$name())] = {
        full: s(call(m, 'full_name')),
        color: s(call(m, 'color')),
        owner: nameOf(call(m, 'owner')),
        closed: bool(call(m, 'closed?')),
        oh: oh
      };
    });
    (call(g, 'companies') || []).forEach(function (c) {
      var cc = {
        name: s(c.$name()),
        owner: nameOf(call(c, 'owner')),
        closed: bool(call(c, 'closed?')),
        value: num(call(c, 'value')),
        revenue: num(call(c, 'revenue')),
        desc: s(call(c, 'desc') || '')
      };
      snap.companies[s(call(c, 'sym')) || s(c.$name())] = cc;
      if (!cc.closed && snap.cash[cc.owner] != null) snap.priv[cc.owner] = (snap.priv[cc.owner] || 0) + cc.value;
    });
    return snap;
  }
  // The step that knows how a dividend moves the share price (title-specific rules).
  function findDivStep(round) {
    var steps = call(round, 'steps') || [],
      i;
    for (i = 0; i < steps.length; i++) if (rt(steps[i], 'share_price_change')) return steps[i];
    return null;
  }
  // make the rules engine call takeSnapshot at the end of every round while a game is replayed
  function installHook() {
    var B = Opal.Engine.Game.Base.prototype;
    // Each load of this script installs its own hook around the engine's original function,
    // so clicking the bookmark again (or a newer version) never leaves a stale hook in charge.
    if (B.__xxHookOwner === ST.token) return;
    var orig = B.__xxOrigSPI || B.$store_player_info;
    if (typeof orig !== 'function') return;
    B.__xxOrigSPI = orig;
    B.__xxHookOwner = ST.token;
    B.$store_player_info = function () {
      var r = orig.apply(this, arguments);
      try {
        var ds = findDivStep(this.round);
        if (ds) this.__xxDivStep = ds;
      } catch (e) {}
      if (SNAP && SNAP.active) {
        try {
          if (bool(call(this.round, 'show_in_history?'))) SNAP.list.push(takeSnapshot(this));
        } catch (e) {
          SNAP.err = String(e);
        }
      }
      return r;
    };
    B.__xxHooked = true;
  }
  // Each title's rules live in /assets/<fs_name>.js and are loaded on demand (same as the site does).
  function ensureTitle(title) {
    var meta = Opal.Engine.$meta_by_title(title);
    if (nil(meta)) return Promise.reject(new Error('Unknown title ' + title));
    var fs = s(meta.$fs_name()),
      dep = null;
    try {
      if (meta['$const_defined?']('DEPENDS_ON')) dep = s(meta.$const_get('DEPENDS_ON'));
    } catch (e) {}
    return (dep ? ensureTitle(dep) : Promise.resolve())
      .then(function () {
        if (Opal.modules['engine/game/' + fs + '/game']) return;
        return new Promise(function (res, rej) {
          var sc = document.createElement('script');
          sc.src = '/assets/' + fs + '.js';
          sc.onload = res;
          sc.onerror = function () {
            rej(new Error('Could not load rules for ' + title));
          };
          document.head.appendChild(sc);
        });
      })
      .then(function () {
        Opal.top.$require_tree('engine/game/' + fs);
      });
  }
  // replay a game from its JSON text with the site's rules engine and return the engine's game object
  function loadGame(text) {
    installHook();
    SNAP = { active: true, list: [] };
    try {
      var g = Opal.Engine.Game.$load(Opal.JSON.$parse(text));
    } finally {
      SNAP.active = false;
    }
    g.__xxSnaps = SNAP.list;
    return g;
  }
  // Apply only the new moves to a game that is already replayed. Returns false when a full
  // replay is needed instead (undo/redo, an engine error, or the engine handing back a new game).
  function applyActions(g, actions) {
    installHook();
    SNAP = { active: true, list: g.__xxSnaps || (g.__xxSnaps = []) };
    try {
      for (var i = 0; i < actions.length; i++) {
        var a = actions[i];
        if (!a || a.type === 'undo' || a.type === 'redo') return false;
        var r = g.$process_action(Opal.JSON.$parse(JSON.stringify(a)));
        if (r !== g || !nil(call(g, 'exception'))) return false;
      }
      return true;
    } catch (e) {
      return false;
    } finally {
      SNAP.active = false;
    }
  }

  // Reads the engine's own log lines (and the value history) into the 0.15 data cards.
  function analyse(gameLog, routeTable, vh, players, ticker, snaps, endInfo, finished) {
    var out = { track: [], money: null, val: [], trains: null, moments: [], range: null };
    var N = function (t) {
      var q = String(t == null ? '' : t)
        .replace(/,/g, '')
        .match(/-?\d+(\.\d+)?/);
      return q ? parseFloat(q[0]) : 0;
    };
    var CUR = '[^\\d\\s]{0,3}\\s?([\\d,]+(?:\\.\\d+)?)';
    var pn = {},
      pnames = players.map(function (p) {
        return p.name;
      });
    pnames.forEach(function (n) {
      pn[n] = 1;
    });
    var cn = {};
    ticker.forEach(function (t2) {
      cn[t2.name] = t2;
    });
    var byLab = {};
    snaps.forEach(function (sn) {
      byLab[sn.label] = sn;
    });
    if (!gameLog) return out;
    // --- track spending vs revenue
    var tr = {},
      getT = function (n) {
        return tr[n] || (tr[n] = { corp: n, tiles: 0, tileCost: 0, tokens: 0, tokenCost: 0, rev: 0, runs: 0 });
      };
    var rxTile = new RegExp(
      '^(.+?)(?: \\([^)]*\\))? (?:spends ' + CUR + ' and )?lays tile #(\\S+) with rotation \\d+ on (\\S+)'
    );
    var rxTok = new RegExp(
      '^(.+?)(?: \\([^)]*\\))? places a token on \\S+(?: \\([^)]*\\))?\\s*(?:for ' + CUR + ')?\\s*$'
    );
    var rxTokBuy = new RegExp('^(.+?) buys (\\d+) tokens? for ' + CUR);
    // --- money sources
    var ms = {};
    pnames.forEach(function (n) {
      ms[n] = { div: 0, priv: 0, sales: 0 };
    });
    var rxDiv = /^(.+?) pays out .*per share \((.*)\)\s*$/,
      rxPart = new RegExp('^' + CUR + ' to (.+)$');
    var rxPriv = new RegExp('^(.+?) collects ' + CUR + ' from ');
    var rxSell = new RegExp('^(.+?) (?:sells|shorts) .*? (?:and receives|for) ' + CUR + '\\s*$');
    // --- trains
    var tilesLaid = {},
      presChanges = [],
      cashRounds = [],
      prio = [],
      rxBuy = new RegExp('^(.+?) (?:buys an? .*?share of .*? for|wins bid on .*? for) ' + CUR),
      rxPrio = /^(.+?) has priority deal/;
    var sales = [],
      pres = {},
      firstTok = {},
      rxPres = /^(.+?) becomes the president of (.+)$/,
      rxTokHex = /^(.+?)(?: \([^)]*\))? places a token on (\S+)/;
    var trains = [],
      depot = {},
      rxTrain = new RegExp('^(.+?) buys an? (\\S+) train for ' + CUR + ' from (.+?)(?: \\(.*\\))?\\s*$');
    var pEnt = null;
    gameLog.rounds.forEach(function (rd) {
      var cr = { label: rd.label, pp: {} };
      pnames.forEach(function (n) {
        cr.pp[n] = { div: 0, priv: 0, sales: 0, buys: 0 };
      });
      cashRounds.push(cr);
      rd.lines.forEach(function (ln) {
        var q = ln.msg,
          mm;
        if ((mm = rxPrio.exec(q)) && pn[mm[1]]) {
          pEnt = { label: rd.label, who: mm[1], first: '' };
          prio.push(pEnt);
        } else if (
          pEnt &&
          !pEnt.first &&
          /^(Stock|SR)/i.test(rd.label.replace(/^.*?(Stock)/i, '$1')) &&
          ln.u === pEnt.who &&
          / (buys|pars|sells|passes|bids)/.test(q) &&
          !/priority/.test(q)
        ) {
          pEnt.first = q;
          pEnt.label = rd.label;
        }
        if ((mm = rxBuy.exec(q)) && pn[mm[1]]) cr.pp[mm[1]].buys += N(mm[2]);
        if ((mm = rxPres.exec(q)) && cn[mm[2]]) {
          if (pres[mm[2]] !== mm[1])
            presChanges.push({ corp: mm[2], from: pres[mm[2]] || '', to: mm[1], label: rd.label, id: ln.id });
          pres[mm[2]] = mm[1];
        }
        if ((mm = rxTokHex.exec(q)) && cn[mm[1]] && !firstTok[mm[1]])
          firstTok[mm[1]] = { hex: mm[2], round: rd.label, id: ln.id };
        if ((mm = rxTile.exec(q)) && cn[mm[1]]) {
          var c1 = getT(mm[1]);
          c1.tiles++;
          if (mm[2]) c1.tileCost += N(mm[2]);
          var th0 = tilesLaid[mm[4]] || (tilesLaid[mm[4]] = { n: 0 });
          th0.n++;
          th0.corp = mm[1];
          th0.tile = mm[3];
          th0.round = rd.label;
          th0.id = ln.id;
          th0.who = pres[mm[1]] || '';
          return;
        }
        if ((mm = rxTok.exec(q)) && cn[mm[1]]) {
          var c2 = getT(mm[1]);
          c2.tokens++;
          if (mm[2]) c2.tokenCost += N(mm[2]);
          return;
        }
        if ((mm = rxTokBuy.exec(q)) && cn[mm[1]]) {
          getT(mm[1]).tokenCost += N(mm[3]);
          return;
        }
        if ((mm = rxDiv.exec(q))) {
          mm[2].split(', ').forEach(function (part) {
            var pp = rxPart.exec(part);
            if (pp && pn[pp[2]]) {
              var dv = N(pp[1]) * (/^[^\d]*-/.test(part) ? -1 : 1);
              ms[pp[2]].div += dv;
              cr.pp[pp[2]].div += dv;
            }
          });
          return;
        }
        if ((mm = rxPriv.exec(q)) && pn[mm[1]]) {
          ms[mm[1]].priv += N(mm[2]);
          cr.pp[mm[1]].priv += N(mm[2]);
          return;
        }
        if ((mm = rxSell.exec(q)) && pn[mm[1]]) {
          ms[mm[1]].sales += N(mm[2]);
          cr.pp[mm[1]].sales += N(mm[2]);
          if (/ sells /.test(q)) {
            var sc = null;
            Object.keys(cn).forEach(function (nm) {
              if (!sc && (' ' + q + ' ').indexOf(' ' + nm + ' ') >= 0) sc = nm;
            });
            var sm = /sells (\d+) shares/.exec(q),
              sn2 = sm ? +sm[1] : 1;
            if (sc) sales.push({ who: mm[1], corp: sc, n: sn2, per: N(mm[2]) / sn2, round: rd.label, id: ln.id });
          }
          return;
        }
        if ((mm = rxTrain.exec(q))) {
          var price = N(mm[3]),
            from = mm[4],
            isDepot = /depot/i.test(from);
          if (isDepot && depot[mm[2]] == null) depot[mm[2]] = price;
          trains.push({
            round: rd.label,
            id: ln.id,
            buyer: mm[1],
            train: mm[2],
            price: price,
            from: isDepot ? 'Depot' : from,
            depot: isDepot,
            pres: pres[mm[1]] || ''
          });
        }
      });
    });
    routeTable.forEach(function (R) {
      R.corps.forEach(function (c) {
        if (c.totalN != null && c.trains.length && cn[c.corp]) {
          var t3 = getT(c.corp);
          t3.rev += c.totalN;
          t3.runs++;
        }
      });
    });
    out.track = Object.keys(tr)
      .map(function (k) {
        return tr[k];
      })
      .filter(function (x) {
        return x.tiles || x.tokens || x.tokenCost;
      })
      .sort(function (a, b) {
        return b.tileCost + b.tokenCost - (a.tileCost + a.tokenCost) || b.rev - a.rev;
      });
    if (
      pnames.some(function (n) {
        return ms[n].div || ms[n].priv || ms[n].sales;
      })
    )
      out.money = pnames.map(function (n) {
        return { name: n, div: ms[n].div, priv: ms[n].priv, sales: ms[n].sales };
      });
    trains.forEach(function (t4) {
      t4.list = depot[t4.train] != null ? depot[t4.train] : null;
    });
    if (trains.length) out.trains = trains;
    // --- valuation: price against what the company has paid per share lately
    ticker.forEach(function (t5) {
      if (t5.closed || !t5.price) return;
      var pays = [];
      routeTable.forEach(function (R) {
        R.corps.forEach(function (c) {
          if (c.corp !== t5.name || !c.trains.length) return;
          if (/^pays out/.test(c.kind)) pays.push(N(c.kind.replace(/^pays out/, '')));
          else if (/^withholds/.test(c.kind)) pays.push(0);
        });
      });
      if (!pays.length) return;
      var last = pays.slice(-3),
        avg =
          last.reduce(function (a, b) {
            return a + b;
          }, 0) / last.length;
      out.val.push({
        corp: t5.name,
        color: t5.color,
        price: t5.price,
        last: last,
        avg: avg,
        yld: (avg / t5.price) * 100,
        payback: avg > 0 ? t5.price / avg : null
      });
    });
    out.val.sort(function (a, b) {
      return b.yld - a.yld;
    });
    // --- key moments from the value history
    var L = vh.labels,
      S = vh.series,
      mo = [];
    var actOf = function (f) {
      var sn = byLab[L[f]];
      return sn && sn.act > 0 ? sn.act : 0;
    };
    var lead = function (f) {
      var bi = -1,
        bv = -Infinity;
      S.forEach(function (ser, i) {
        var v = ser[f];
        if (v != null && v > bv) {
          bv = v;
          bi = i;
        }
      });
      return bi;
    };
    var prevL = lead(0),
      changes = [];
    for (var f = 1; f < L.length; f++) {
      var ld = lead(f);
      if (ld !== prevL && ld >= 0 && prevL >= 0 && S[ld][f] > S[prevL][f])
        changes.push({
          f: f,
          kind: 'lead',
          text: pnames[ld] + ' takes the lead from ' + pnames[prevL] + ' (' + S[ld][f] + ' to ' + S[prevL][f] + ')',
          act: actOf(f)
        });
      if (ld >= 0) prevL = ld;
    }
    var swings = [];
    for (var f2 = 1; f2 < L.length; f2++)
      S.forEach(function (ser, i) {
        if (ser[f2] != null && ser[f2 - 1] != null && /^(OR|SR)/.test(L[f2]))
          swings.push({ f: f2, i: i, d: ser[f2] - ser[f2 - 1] });
      });
    swings.sort(function (a, b) {
      return Math.abs(b.d) - Math.abs(a.d);
    });
    var picked = {};
    swings.slice(0, 4).forEach(function (w) {
      if (picked[w.f + '|' + w.i]) return;
      picked[w.f + '|' + w.i] = 1;
      mo.push({
        f: w.f,
        kind: w.d > 0 ? 'gain' : 'loss',
        amt: w.d,
        who: pnames[w.i],
        label: L[w.f],
        text: pnames[w.i] + (w.d > 0 ? ' gains ' : ' loses ') + Math.abs(w.d) + ' in value in ' + L[w.f],
        act: actOf(w.f)
      });
    });
    var best = null;
    routeTable.forEach(function (R) {
      R.corps.forEach(function (c) {
        if (c.trains.length && c.totalN != null && (!best || c.totalN > best.v))
          best = { v: c.totalN, corp: c.corp, label: R.label, round: R.round };
      });
    });
    if (best) {
      var bl = null;
      gameLog.rounds[best.round].lines.forEach(function (ln) {
        if (!bl && ln.id > 0 && ln.msg.indexOf(best.corp + ' runs') === 0) bl = ln.id;
      });
      mo.push({
        f: 1e9,
        kind: 'run',
        text:
          'Best single run: ' +
          best.corp +
          ' earns ' +
          best.v +
          ' (' +
          best.label.replace(/^Operating Round/, 'OR') +
          ')',
        act: bl || 0,
        raw: best.v
      });
    }
    out.moments = changes
      .slice(-6)
      .concat(mo)
      .sort(function (a, b) {
        return a.f - b.f;
      });
    out.sales = sales;
    var mapLab0 = function (lab) {
      return String(lab)
        .replace(/^Operating Round /, 'OR ')
        .replace(/^Stock Round /, 'SR ')
        .replace(/ \(of \d+\)$/, '');
    };
    out.tilesLaid = tilesLaid;
    out.presChanges = presChanges
      .filter(function (x) {
        return x.from;
      })
      .map(function (x) {
        x.lab = mapLab0(x.label);
        return x;
      });
    out.cash = cashRounds
      .filter(function (c) {
        return pnames.some(function (n) {
          var o = c.pp[n];
          return o.div || o.priv || o.sales || o.buys;
        });
      })
      .map(function (c) {
        return { label: mapLab0(c.label), pp: c.pp };
      });
    out.prio = prio.map(function (x) {
      x.lab = mapLab0(x.label);
      return x;
    });
    var mapLab = function (lab) {
      return String(lab)
        .replace(/^Operating Round /, 'OR ')
        .replace(/^Stock Round /, 'SR ')
        .replace(/ \(of \d+\)$/, '');
    };
    out.withholds = [];
    routeTable.forEach(function (R) {
      var lab = mapLab(R.label),
        sn = byLab[lab];
      R.corps.forEach(function (c) {
        if (c.trains.length && /^withholds/.test(c.kind) && c.totalN > 0 && cn[c.corp]) {
          var gets = {},
            pcts = {},
            pr0 = '';
          if (sn)
            pnames.forEach(function (n) {
              var hh = (sn.hold[n] || {})[c.corp];
              if (hh && hh.pct) {
                gets[n] = Math.round((c.totalN * hh.pct) / 100);
                pcts[n] = hh.pct;
                if (hh.pres) pr0 = n;
              }
            });
          out.withholds.push({ corp: c.corp, label: lab, rev: c.totalN, gets: gets, pcts: pcts, pres: pr0 });
        }
      });
    });
    // more key moments: price crashes, closures, first tokens
    var prevS = null,
      crashes = [],
      closed = {};
    snaps.forEach(function (sn) {
      if (prevS && sn.label !== 'Now')
        Object.keys(sn.prices).forEach(function (nm) {
          var a = prevS.prices[nm],
            b = sn.prices[nm];
          if (a > 0 && b != null && b < a)
            crashes.push({ nm: nm, a: a, b: b, pct: (a - b) / a, label: sn.label, act: sn.act });
        });
      if (prevS)
        Object.keys(prevS.prices).forEach(function (nm) {
          if (sn.prices[nm] == null && !closed[nm]) {
            closed[nm] = 1;
            var fi = L.indexOf(sn.label);
            if (fi >= 0)
              mo.push({
                f: fi,
                kind: 'close',
                text: nm + ' closes or merges (' + sn.label + ')',
                act: sn.act > 0 ? sn.act : 0
              });
          }
        });
      prevS = sn;
    });
    crashes.sort(function (a, b) {
      return b.pct - a.pct;
    });
    crashes
      .filter(function (x) {
        return x.pct >= 0.2;
      })
      .slice(0, 3)
      .forEach(function (x) {
        var fi = L.indexOf(x.label);
        if (fi >= 0)
          mo.push({
            f: fi,
            kind: 'crash',
            text:
              x.nm + ' share price falls ' + Math.round(x.pct * 100) + '% (' + x.a + ' to ' + x.b + ') in ' + x.label,
            act: x.act > 0 ? x.act : 0
          });
      });
    Object.keys(firstTok).forEach(function (nm) {
      var ft = firstTok[nm],
        lab = mapLab(ft.round),
        fi = L.indexOf(lab);
      mo.push({
        f: fi >= 0 ? fi : 0,
        kind: 'token',
        text: nm + ' places its first token on ' + ft.hex + (fi >= 0 ? ' (' + lab + ')' : ''),
        act: ft.id > 0 ? ft.id : 0
      });
    });
    out.moments = changes
      .slice(-6)
      .concat(mo)
      .sort(function (a, b) {
        return a.f - b.f;
      });
    // --- score range at the end of the game (rough, from the recent pace of each player's value)
    if (!finished && L.length >= 4) {
      var ors = [];
      for (var f3 = 0; f3 < L.length; f3++) if (/^OR/.test(L[f3])) ors.push(f3);
      var nOR = endInfo && endInfo.bankORs ? Math.max(1, Math.round(endInfo.bankORs)) : 3;
      if (ors.length >= 3) {
        var rows = players.map(function (p, i) {
          var gains = [];
          for (var z = Math.max(1, ors.length - 4); z < ors.length; z++) {
            var a1 = S[i][ors[z]],
              b1 = S[i][ors[z - 1]];
            if (a1 != null && b1 != null) gains.push(a1 - b1);
          }
          var now = S[i][L.length - 1],
            lo = Math.min.apply(null, gains),
            hi = Math.max.apply(null, gains),
            av =
              gains.reduce(function (a, b) {
                return a + b;
              }, 0) / (gains.length || 1);
          return { name: p.name, now: now, low: now + lo * nOR, high: now + hi * nOR, mid: now + av * nOR };
        });
        var rk = function (key) {
          var o = rows.slice().sort(function (a, b) {
            return b[key] - a[key];
          });
          rows.forEach(function (r) {
            r['r_' + key] = o.indexOf(r) + 1;
          });
        };
        rk('now');
        rk('mid');
        rk('low');
        rk('high');
        out.range = { rows: rows, n: nOR, fromBank: !!(endInfo && endInfo.bankORs) };
      }
    }
    // ownership over time (share of each company held by each player, per frame) and who holds what now
    try {
      var oc = {},
        olab = [];
      snaps.forEach(function (sn, si) {
        olab.push(sn.label);
      });
      Object.keys(cn).forEach(function (nm) {
        oc[nm] = {};
        pnames.forEach(function (n) {
          oc[nm][n] = snaps.map(function (sn) {
            var hh = (sn.hold[n] || {})[nm];
            return hh && hh.pct ? hh.pct : 0;
          });
        });
      });
      out.own = { labels: olab, corps: oc };
    } catch (eO) {
      out.own = null;
    }
    return out;
  }
  // Loans, shorts and takeovers (the 1817 family): the market zones, open shorts, the M&A log and the auction in progress.
  // Everything here is read from the rules engine or its log; nothing is guessed from the title's name.
  function dealInfo(g, r, corps, log, finished, loanInfo) {
    var ZONE = /^(acquisition|liquidation)$/;
    var mkt = call(call(g, 'stock_market'), 'market') || [];
    var cellType = function (cl) {
      return cl && !nil(cl) ? s(call(cl, 'type')) : '';
    };
    var hasZones = mkt.some(function (row) {
      return (row || []).some(function (cl) {
        return ZONE.test(cellType(cl));
      });
    });
    var shortsOk = rt(g, 'entity_shorts');
    if (!hasZones && !shortsOk) return null; // titles with loans but no M&A zones keep their loans in the Corporations card
    var loanVal = num(call(g, 'loan_value')) || 0;
    var out = {
      zones: hasZones,
      corps: {},
      shorts: [],
      shortDone: {},
      events: [],
      ma: null,
      liqHad: {},
      loanValue: loanVal,
      shortsOk: shortsOk
    };
    var engCorp = {};
    g.$corporations().forEach(function (co) {
      engCorp[s(co.$name())] = co;
    });
    corps.forEach(function (c) {
      var co = engCorp[c.name];
      if (!co) return;
      var sp = call(co, 'share_price'),
        o = { zone: '', toMA: null, size: '', debt: c.loans * loanVal };
      if (sp) {
        o.zone = cellType(sp);
        var xy = call(sp, 'coordinates');
        if (hasZones && xy && xy.length) {
          var row = mkt[num(xy[0])] || [],
            col = num(xy[1]),
            j = col,
            n = 0;
          if (ZONE.test(o.zone)) o.toMA = 0;
          else {
            for (j = col - 1; j >= 0; j--) {
              var cl = row[j];
              if (!cl || nil(cl)) continue;
              n++;
              if (ZONE.test(cellType(cl))) {
                o.toMA = n;
                break;
              }
            }
          }
        }
      }
      try {
        if (rt(g, 'corporation_size_name')) o.size = s(g.$corporation_size_name(co));
      } catch (eSz) {}
      try {
        var pl = r.paid_loans;
        o.paid = !!(pl && !nil(pl) && pl['$[]'](co) === true);
      } catch (ePl) {}
      out.corps[c.name] = o;
    });
    // Short ledger from the log: opened at, closed by buying back, settled in a takeover; dividends paid while short
    var open = {},
      divPaid = {},
      done = out.shortDone,
      key = function (p, c) {
        return p + '\u0001' + c;
      };
    var moneyOf = function (txt) {
      var v = Number(String(txt).replace(/[^0-9.-]/g, ''));
      return isFinite(v) ? v : 0;
    };
    var roundLbl = '',
      lastWin = {},
      ev = out.events;
    for (var i = 0; i < log.length; i++) {
      var msg = s(call(log[i], 'message')),
        x;
      if (!msg) continue;
      if ((x = /^-- (.+?) --$/.exec(msg)) && /\bRound\b/.test(x[1]) && !/^Phase /.test(x[1])) {
        roundLbl = x[1].replace(/ \(of \d+\)/, '');
        continue;
      }
      if ((x = /^(.+?) shorts an? (\d+)% share of (.+?) for (\S+)$/.exec(msg))) {
        (open[key(x[1], x[3])] = open[key(x[1], x[3])] || []).push(moneyOf(x[4]));
        continue;
      }
      if (
        (x = /^(.+?) buys an? (\d+)% share of (.+?) (?:from .*? )?for (\S+)$/.exec(msg)) &&
        open[key(x[1], x[3])] &&
        open[key(x[1], x[3])].length
      ) {
        var at = open[key(x[1], x[3])].shift(),
          d0 = (done[x[1]] = done[x[1]] || { n: 0, gain: 0 });
        d0.n++;
        d0.gain += at - moneyOf(x[4]);
        continue;
      }
      if ((x = /^(.+?) (?:pays out|pays) .*?\(([^()]*\bto\b[^()]*)\)\s*$/.exec(msg))) {
        x[2].split(', ').forEach(function (part) {
          var y = /^(\S+) to (.+)$/.exec(part);
          if (y && /-/.test(y[1])) {
            var k2 = key(y[2], x[1]);
            divPaid[k2] = (divPaid[k2] || 0) + Math.abs(moneyOf(y[1]));
          }
        });
        continue;
      }
      if ((x = /^(.+?) wins the auction of (.+?) for (\S+)$/.exec(msg))) {
        lastWin[x[2]] = { who: x[1], price: moneyOf(x[3]) };
        continue;
      }
      if ((x = /^(.+?) acquires (.+?) receiving/.exec(msg)) && engCorp[x[2]]) {
        ev.forEach(function (z) {
          if (z.corp === x[2]) z.done = true;
        });
        ev.push({
          round: roundLbl,
          kind: 'acquired',
          corp: x[2],
          by: x[1],
          who: (lastWin[x[2]] || {}).who || '',
          price: (lastWin[x[2]] || {}).price,
          id: num(call(log[i], 'action_id'))
        });
        continue;
      }
      if ((x = /^(.+?) merges with (.+?) at share price (\S+)/.exec(msg))) {
        // shorts of the absorbed company move to the survivor at the merged price: count the old ones as closed there
        var mp = moneyOf(x[3]);
        Object.keys(open).forEach(function (k5) {
          var pc5 = k5.split('\u0001');
          if (pc5[1] !== x[2] || !open[k5].length) return;
          var d5 = (done[pc5[0]] = done[pc5[0]] || { n: 0, gain: 0 });
          var k6 = key(pc5[0], x[1]);
          open[k6] = open[k6] || [];
          open[k5].forEach(function (at5) {
            d5.n++;
            d5.gain += at5 - mp;
            open[k6].push(mp);
          });
          open[k5] = [];
        });
        ev.push({
          round: roundLbl,
          kind: 'merged',
          corp: x[2],
          by: x[1],
          price: moneyOf(x[3]),
          id: num(call(log[i], 'action_id'))
        });
        continue;
      }
      if ((x = /^(.+?) converts from (\d+) to (\d+) shares/.exec(msg))) {
        ev.push({
          round: roundLbl,
          kind: 'converted',
          corp: x[1],
          from: +x[2],
          to: +x[3],
          id: num(call(log[i], 'action_id'))
        });
        continue;
      }
      if ((x = /^(.+?) has no trains and liquidates/.exec(msg))) {
        ev.push({
          round: roundLbl,
          kind: 'liquidated',
          corp: x[1],
          why: 'it ended its turn without a train',
          id: num(call(log[i], 'action_id'))
        });
        continue;
      }
      if ((x = /^(.+?) cannot afford (\S+) interest and goes into liquidation/.exec(msg))) {
        ev.push({
          round: roundLbl,
          kind: 'liquidated',
          corp: x[1],
          why: 'it could not pay ' + x[2] + ' interest',
          id: num(call(log[i], 'action_id'))
        });
        continue;
      }
      if ((x = /^(.+?) cannot purchase required tokens and liquidates/.exec(msg))) {
        ev.push({
          round: roundLbl,
          kind: 'liquidated',
          corp: x[1],
          why: 'it could not buy the stations it needed',
          id: num(call(log[i], 'action_id'))
        });
        continue;
      }
      if ((x = /^-- (.+?) enters liquidation \(it has no president\) --/.exec(msg))) {
        ev.push({
          round: roundLbl,
          kind: 'liquidated',
          corp: x[1],
          why: 'its president went bankrupt',
          id: num(call(log[i], 'action_id'))
        });
        continue;
      }
      if ((x = /^(.+?) is being liquidated, bank offers \S+, corporation had (\S+) and (\d+) loans?/.exec(msg))) {
        out.liqHad[x[1]] = { cash: moneyOf(x[2]), loans: +x[3] };
        var lastE = null;
        for (var e0 = ev.length - 1; e0 >= 0; e0--)
          if (ev[e0].corp === x[1]) {
            lastE = ev[e0];
            break;
          }
        if (!lastE || lastE.kind !== 'liquidated' || lastE.done)
          ev.push({
            round: roundLbl,
            kind: 'liquidated',
            corp: x[1],
            why: 'its share price fell into the liquidation zone',
            id: num(call(log[i], 'action_id'))
          });
        continue;
      }
      if ((x = /^(.+?) offered for acquisition$/.exec(msg))) {
        ev.push({ round: roundLbl, kind: 'offered', corp: x[1], id: num(call(log[i], 'action_id')) });
        continue;
      }
      if ((x = /^Bank liquidates (.+?) for /.exec(msg))) {
        ev.forEach(function (z) {
          if (z.corp === x[1]) z.done = true;
        });
        ev.push({ round: roundLbl, kind: 'closed', corp: x[1], id: num(call(log[i], 'action_id')) });
        continue;
      }
      if ((x = /^(.+?) settles (.+?) debts for (\S+)$/.exec(msg))) {
        for (var e1 = ev.length - 1; e1 >= 0; e1--)
          if (ev[e1].corp === x[2]) {
            ev[e1].debtBy = x[1];
            ev[e1].debt = moneyOf(x[3]);
            break;
          }
        continue;
      }
      if ((x = /^(.+?) settles with shareholders (\S+) = (\S+)(?: \((.*)\))?$/.exec(msg))) {
        for (var e2 = ev.length - 1; e2 >= 0; e2--)
          if (ev[e2].corp === x[1] && ev[e2].kind !== 'offered') {
            ev[e2].perShare = moneyOf(x[3]);
            break;
          }
        // every short of this company is settled here
        Object.keys(open).forEach(function (k3) {
          var pc = k3.split('\u0001');
          if (pc[1] !== x[1] || !open[k3].length) return;
          var d1 = (done[pc[0]] = done[pc[0]] || { n: 0, gain: 0 });
          open[k3].forEach(function (at2) {
            d1.n++;
            d1.gain += at2 - moneyOf(x[3]);
          });
          open[k3] = [];
        });
        continue;
      }
    }
    // Open shorts: the engine is the truth for how many; the log gives the prices they were opened at (the latest ones)
    if (shortsOk)
      g.$players().forEach(function (p) {
        var pn = s(p.$name());
        g.$corporations().forEach(function (co) {
          var sh = [];
          try {
            sh = g.$entity_shorts(p, co) || [];
          } catch (eS) {
            return;
          }
          if (!sh.length) return;
          var cn = s(co.$name()),
            c = corps.filter(function (z) {
              return z.name === cn;
            })[0],
            prices = (open[key(pn, cn)] || []).slice(-sh.length);
          var pct = sh.reduce(function (a, z) {
            return a + Math.abs(num(call(z, 'percent')));
          }, 0);
          var avg = prices.length
            ? prices.reduce(function (a, z) {
                return a + z;
              }, 0) / prices.length
            : null;
          var now = c && c.price != null ? c.price : null;
          out.shorts.push({
            player: pn,
            corp: cn,
            n: sh.length,
            pct: pct,
            avg: avg,
            known: prices.length,
            price: now,
            paper: avg != null && now != null ? (avg - now) * sh.length : null,
            div: divPaid[key(pn, cn)] || 0
          });
        });
      });
    out.divPaid = {};
    Object.keys(divPaid).forEach(function (k4) {
      var pn2 = k4.split('\u0001')[0];
      out.divPaid[pn2] = (out.divPaid[pn2] || 0) + divPaid[k4];
    });
    // The takeover auction in progress (Acquisition round)
    try {
      var st = call(r, 'active_step'),
        stn = st ? s(st.$class().$name()).split('::').pop() : '';
      if (!finished && st && stn === 'Acquire') {
        var target = call(st, 'auctioning_corporation') || call(st, 'auctioning') || st.offer,
          mode = s(st.mode);
        if (target && !nil(target)) {
          var tn = s(target.$name()),
            hb = null;
          try {
            hb = st.$highest_bid(target);
          } catch (eH) {
            hb = null;
          }
          var tc =
            corps.filter(function (z) {
              return z.name === tn;
            })[0] || {};
          var minBid = null;
          try {
            minBid = num(st.$min_bid(target));
          } catch (eM) {}
          var had = mode === 'liquidate' ? out.liqHad[tn] : null;
          out.ma = {
            corp: tn,
            mode: mode,
            color: tc.color,
            cash: had ? had.cash : tc.cash,
            loans: had ? had.loans : tc.loans,
            trains: (tc.trains || []).map(function (z) {
              return z.name;
            }),
            shares: tc.totalShares,
            price: tc.price,
            president: tc.president,
            minBid: minBid,
            high: hb && !nil(hb) ? { price: num(hb.$price()), who: nameOf(call(hb, 'entity')) } : null,
            queue: (call(r, 'offering') || [])
              .map(function (z) {
                return s(z.$name());
              })
              .filter(function (z) {
                return z !== tn;
              }),
            offerOnly: !!(st.offer && !nil(st.offer) && st.offer === target)
          };
        }
      }
    } catch (eMa) {}
    return out;
  }
  // turn the replayed game into the plain data model every card is drawn from (players, companies, market, trains, routes, log, live turn)
  function extract(g, raw) {
    var cfg = Object.assign({}, CONFIG.default, CONFIG[raw.title] || {});
    var money = function (v) {
      try {
        var str = s(g.$format_currency(Math.round(Math.abs(v))));
        str = str.replace(/\d{4,}/, function (x) {
          return x.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        });
        return (v < 0 && Math.round(v) !== 0 ? '\u2212' : '') + str;
      } catch (e) {
        return String(Math.round(v));
      }
    };
    var r = g.$round();
    var finished = bool(call(g, 'finished'));
    var roundName = s(call(r, 'name')) || s(r.$class().$name()).split('::').pop();
    var roundLabel = /Stock/i.test(roundName)
      ? 'SR ' + s(g.$turn())
      : /Operating/i.test(roundName)
        ? 'OR ' + s(g.$turn()) + '.' + s(call(r, 'round_num'))
        : roundName + ' ' + s(g.$turn());

    // Players
    var players = g.$players().map(function (p, i) {
      var hist = (call(p, 'history') || []).map(function (h) {
        var rn = s(call(h, 'round_name'));
        var lab =
          rn === 'SR'
            ? 'SR ' + s(call(h, 'turn'))
            : rn === 'OR'
              ? 'OR ' + s(call(h, 'turn')) + '.' + s(call(h, 'round_no'))
              : rn + ' ' + s(call(h, 'turn'));
        return { label: lab, value: num(call(h, 'value')) };
      });
      return {
        name: s(p.$name()),
        idx: i,
        cash: num(p.$cash()),
        value: num(call(g, 'player_value', p)),
        certs: num(call(g, 'num_certs', p)),
        certLimit: num(call(g, 'cert_limit', p) || call(g, 'cert_limit')),
        bankrupt: bool(call(p, 'bankrupt')),
        hist: hist
      };
    });
    // Colours follow the fixed seat order of the game data, not the engine's current order
    // (some titles reorder players during the game, which used to swap colours between rounds).
    (raw.players || []).forEach(function (rp, ri) {
      players.forEach(function (pp) {
        if (pp.name === rp.name) {
          pp.uid = rp.id;
          pp.idx = ri;
        }
      });
    });

    // Some titles have a non-human "player" such as a bank (The Old Prince 1871): keep it out of the standings
    var humanNames = {},
      botPlayers = [];
    (raw.players || []).forEach(function (p) {
      humanNames[p.name] = 1;
    });
    if (Object.keys(humanNames).length)
      players = players.filter(function (p) {
        if (humanNames[p.name]) return true;
        botPlayers.push(p);
        return false;
      });

    // Value history: dedupe consecutive identical labels (keep last), align by index
    var vh = {
      labels: [],
      series: players.map(function () {
        return [];
      })
    };
    var n0 = players.length ? players[0].hist.length : 0;
    for (var k = 0; k < n0; k++) {
      var lab = players[0].hist[k].label;
      var vals = players.map(function (p) {
        return p.hist[k] ? p.hist[k].value : null;
      });
      if (vh.labels.length && vh.labels[vh.labels.length - 1] === lab) {
        vh.series.forEach(function (ser, i) {
          ser[ser.length - 1] = vals[i];
        });
      } else {
        vh.labels.push(lab);
        vh.series.forEach(function (ser, i) {
          ser.push(vals[i]);
        });
      }
    }
    // add "now" point if game moved on since last history entry
    var nowVals = players.map(function (p) {
      return p.value;
    });
    var lastVals = vh.series.map(function (ser) {
      return ser[ser.length - 1];
    });
    if (
      !vh.labels.length ||
      nowVals.some(function (v, i) {
        return v !== lastVals[i];
      })
    ) {
      vh.labels.push('Now');
      vh.series.forEach(function (ser, i) {
        ser.push(nowVals[i]);
      });
    }

    // Corporations
    var corpObjs = g.$corporations().concat(call(g, 'minors') || []);
    var corps = g
      .$corporations()
      .filter(function (c) {
        return bool(call(c, 'floated?')) || bool(call(c, 'ipoed'));
      })
      .map(function (c) {
        var sp = call(c, 'share_price');
        var owner = call(c, 'owner');
        var oh = [];
        var ohash = call(c, 'operating_history');
        if (ohash)
          ohash.$to_a().forEach(function (kv) {
            var key = kv[0],
              info = kv[1];
            var div = call(info, 'dividend');
            var kind = div && rt(div, 'kind') ? s(div.$kind()) : div ? 'none' : '';
            oh.push({
              label: 'OR ' + s(key[0]) + '.' + s(key[1]),
              t: num(key[0]),
              r: num(key[1]),
              revenue: num(call(info, 'revenue')),
              kind: kind
            });
          });
        return {
          name: s(c.$name()),
          fullName: s(call(c, 'full_name')),
          color: s(call(c, 'color')) || '#888',
          cash: num(c.$cash()),
          price: sp ? num(call(sp, 'price')) : null,
          president: owner && rt(owner, 'name') ? s(owner.$name()) : '',
          trains: (call(c, 'trains') || []).map(function (t) {
            return {
              name: s(t.$name()),
              sym: s(call(t, 'sym')),
              rustsOn: s(call(t, 'rusts_on')),
              obsoleteOn: s(call(t, 'obsolete_on'))
            };
          }),
          operated: bool(call(c, 'operated?')),
          floated: bool(call(c, 'floated?')),
          closed: bool(call(c, 'closed?')),
          oh: oh,
          tokensLeft: (call(c, 'tokens') || []).filter(function (t) {
            return !bool(call(t, 'used'));
          }).length,
          tokensTotal: (call(c, 'tokens') || []).length,
          loans: (call(c, 'loans') || []).length,
          maxLoans: num(call(g, 'maximum_loans', c)),
          interestOwed: (call(c, 'loans') || []).length ? num(call(g, 'interest_owed', c)) : 0,
          ipoShares: num(call(c, 'num_ipo_shares')),
          marketShares: num(call(c, 'num_market_shares')),
          totalShares: num(call(c, 'total_shares')) || 10,
          sharePct: num(call(c, 'share_percent')) || 10,
          trainLimit: num(call(g.$phase(), 'train_limit', c))
        };
      });
    var corpColor = {};
    corps.forEach(function (c) {
      corpColor[c.name] = c.color;
    });

    // Revenue per OR
    var orKeys = {};
    corps.forEach(function (c) {
      c.oh.forEach(function (o) {
        orKeys[o.label] = o.t * 100 + o.r;
      });
    });
    var orLabels = Object.keys(orKeys).sort(function (a, b) {
      return orKeys[a] - orKeys[b];
    });
    var revenue = {
      labels: orLabels,
      series: corps.map(function (c) {
        var m = {};
        c.oh.forEach(function (o) {
          m[o.label] = o;
        });
        return {
          name: c.name,
          color: c.color,
          values: orLabels.map(function (l) {
            return m[l] ? m[l].revenue : null;
          }),
          kinds: orLabels.map(function (l) {
            return m[l] ? m[l].kind : null;
          })
        };
      })
    };

    // Share prices from the log, sampled at the end of each round
    var log = g.$log();
    var known = {};
    corpObjs.forEach(function (c) {
      known[s(c.$name())] = 1;
    });
    var spLabels = [],
      spRows = [],
      cur = {},
      lastCorp = null,
      curLabel = 'Start';
    var moveRx = /^(\S+?)'s share price (?:moves|changes|goes|drops|rises).*?from \D*([\d,.]+) to \D*([\d,.]+)/i;
    var parRx = /^(.+?) (?:pars|floats) (\S+) at \D*([\d,.]+)/i;
    var newRx = /New share price: \D*([\d,.]+)/i;
    function pushSample() {
      spLabels.push(curLabel);
      spRows.push(Object.assign({}, cur));
    }
    for (var i = 0; i < log.length; i++) {
      var msg = s(log[i].$message());
      var rm = msg.match(/^-- (Stock Round|Operating Round) ([\d.]+)/);
      if (rm) {
        if (Object.keys(cur).length) pushSample();
        curLabel = (rm[1] === 'Stock Round' ? 'SR ' : 'OR ') + rm[2];
        continue;
      }
      var first = msg.split(/[\s']/)[0];
      if (known[first]) lastCorp = first;
      var mm = msg.match(moveRx);
      if (mm && known[mm[1]]) {
        cur[mm[1]] = num(mm[3].replace(/,/g, ''));
        lastCorp = mm[1];
        continue;
      }
      var pm = msg.match(parRx);
      if (pm && known[pm[2]]) {
        cur[pm[2]] = num(pm[3].replace(/,/g, ''));
        lastCorp = pm[2];
        continue;
      }
      var nm = msg.match(newRx);
      if (nm && lastCorp) cur[lastCorp] = num(nm[1].replace(/,/g, ''));
    }
    corps.forEach(function (c) {
      if (c.price != null) cur[c.name] = c.price;
    });
    curLabel = 'Now';
    pushSample();
    var spCorps = {};
    spRows.forEach(function (row) {
      Object.keys(row).forEach(function (k) {
        spCorps[k] = 1;
      });
    });
    var prices = {
      labels: spLabels,
      series: Object.keys(spCorps).map(function (name) {
        return {
          name: name,
          color: corpColor[name] || '#9a9a9a',
          values: spRows.map(function (row) {
            return row[name] == null ? null : row[name];
          })
        };
      })
    };

    // ---- Snapshot-based history (exact, per round) ----
    var snaps = (g.__xxSnaps || []).slice();
    var nowSnap = null;
    try {
      nowSnap = takeSnapshot(g);
      nowSnap.label = 'Now';
    } catch (e) {}
    if (nowSnap) {
      var lastSnap = snaps[snaps.length - 1];
      var sig = function (x) {
        return JSON.stringify([x.prices, x.hold, x.cash, x.pos]);
      };
      if (!lastSnap || sig(lastSnap) !== sig(nowSnap)) snaps.push(nowSnap);
    }
    // collapse repeated labels (keep the last of each)
    var snapsU = [];
    snaps.forEach(function (sn) {
      if (snapsU.length && snapsU[snapsU.length - 1].label === sn.label) snapsU[snapsU.length - 1] = sn;
      else snapsU.push(sn);
    });
    snaps = snapsU;
    // Events along the time axis: phase changes and companies that disappear from the market
    var events = [];
    snaps.forEach(function (sn, k) {
      if (!k) return;
      var pv = snaps[k - 1];
      if (sn.phase && pv.phase && sn.phase !== pv.phase)
        events.push({ label: sn.label, text: 'Phase ' + sn.phase + ' begins', kind: 'phase' });
      Object.keys(pv.prices).forEach(function (n) {
        if (sn.prices[n] == null) events.push({ label: sn.label, text: n + ' closed or merged', kind: 'close' });
      });
    });
    if (snaps.length > 1) {
      var allCorpNames = {};
      snaps.forEach(function (sn) {
        Object.keys(sn.prices).forEach(function (k) {
          allCorpNames[k] = 1;
        });
      });
      prices = {
        labels: snaps.map(function (sn) {
          return sn.label;
        }),
        series: Object.keys(allCorpNames).map(function (name) {
          return {
            name: name,
            color: corpColor[name] || '#9a9a9a',
            values: snaps.map(function (sn) {
              return sn.prices[name] == null ? null : sn.prices[name];
            })
          };
        })
      };
    }
    // Loans per company at the end of each round (titles with company loans)
    var debtHist = null;
    if (snaps.length > 1) {
      var debtNames = {};
      snaps.forEach(function (sn) {
        Object.keys(sn.loans || {}).forEach(function (k) {
          debtNames[k] = 1;
        });
      });
      if (Object.keys(debtNames).length)
        debtHist = {
          labels: snaps.map(function (sn) {
            return sn.label;
          }),
          series: Object.keys(debtNames).map(function (name) {
            return {
              name: name,
              color: corpColor[name] || '#9a9a9a',
              values: snaps.map(function (sn) {
                return sn.prices[name] == null ? null : (sn.loans || {})[name] || 0;
              })
            };
          })
        };
    }
    // Ticker: price now vs previous round and vs the start of the last stock round
    var ticker = prices.series
      .map(function (ser) {
        var v = ser.values,
          last = null,
          prev = null,
          li = -1;
        for (var a = v.length - 1; a >= 0; a--)
          if (v[a] != null) {
            if (last == null) {
              last = v[a];
              li = a;
            } else if (prev == null) {
              prev = v[a];
              break;
            }
          }
        var first = null;
        for (var b = 0; b < v.length; b++)
          if (v[b] != null) {
            first = v[b];
            break;
          }
        var corp = corps.find(function (c) {
          return c.name === ser.name;
        });
        return {
          name: ser.name,
          color: ser.color,
          price: last,
          prev: prev,
          first: first,
          spark: v,
          closed: corp ? corp.closed : li < v.length - 1,
          into: null,
          how: ''
        };
      })
      .filter(function (t) {
        return t.price != null;
      })
      .sort(function (a, b) {
        return (a.closed ? 1 : 0) - (b.closed ? 1 : 0);
      }); // closed companies last

    // Portfolio per player over time: value by corp (+ cash)
    var corpOrder = prices.series.map(function (x) {
      return x.name;
    });
    corps.forEach(function (c) {
      if (corpOrder.indexOf(c.name) < 0) corpOrder.push(c.name);
    });
    // plus any company someone holds shares in, even one without a share price yet
    snaps.forEach(function (sn) {
      Object.keys(sn.hold).forEach(function (pn) {
        Object.keys(sn.hold[pn]).forEach(function (cn) {
          if (corpOrder.indexOf(cn) < 0) corpOrder.push(cn);
        });
      });
    });
    var portfolio = players.map(function (p) {
      return {
        name: p.name,
        labels: snaps.map(function (sn) {
          return sn.label;
        }),
        cash: snaps.map(function (sn) {
          return sn.cash[p.name] || 0;
        }),
        priv: snaps.map(function (sn) {
          return (sn.priv || {})[p.name] || 0;
        }),
        // whatever the title counts in player value beyond shares, cash and privates (bids, debts, ...)
        other: snaps.map(function (sn) {
          if (!sn.value || sn.value[p.name] == null) return 0;
          var sh = 0,
            hh = sn.hold[p.name] || {};
          Object.keys(hh).forEach(function (k) {
            sh += hh[k].val;
          });
          var o = sn.value[p.name] - sh - (sn.cash[p.name] || 0) - ((sn.priv || {})[p.name] || 0);
          return Math.abs(o) < 0.5 ? 0 : o;
        }),
        series: corpOrder
          .map(function (cn) {
            return {
              name: cn,
              color: corpColor[cn] || '#9a9a9a',
              values: snaps.map(function (sn) {
                var hh = (sn.hold[p.name] || {})[cn];
                return hh ? hh.val : 0;
              })
            };
          })
          .filter(function (ser) {
            return ser.values.some(function (v) {
              return v !== 0;
            });
          })
      };
    });
    var curSnap = snaps.length ? snaps[snaps.length - 1] : null;
    var holdings = {
      corps: corpOrder.filter(function (cn) {
        return (
          curSnap &&
          players.some(function (p) {
            return (curSnap.hold[p.name] || {})[cn];
          })
        );
      }),
      rows: players.map(function (p) {
        var cells = curSnap ? curSnap.hold[p.name] || {} : {},
          priv = curSnap ? (curSnap.priv || {})[p.name] || 0 : 0,
          sh = 0;
        Object.keys(cells).forEach(function (k) {
          sh += cells[k].val;
        });
        var other = p.value - sh - p.cash - priv;
        return {
          name: p.name,
          idx: p.idx,
          cash: p.cash,
          priv: priv,
          other: Math.abs(other) < 0.5 ? 0 : other,
          cells: cells
        };
      })
    };

    // Minors: merge operating history across snapshots (minors can vanish when they close or merge)
    var minorInfo = {};
    snaps.forEach(function (sn) {
      Object.keys(sn.minors).forEach(function (mn) {
        var m = sn.minors[mn],
          mi =
            minorInfo[mn] ||
            (minorInfo[mn] = {
              name: mn,
              full: m.full,
              color: m.color,
              owners: [],
              oh: {},
              lastSeen: sn.label,
              closed: m.closed
            });
        Object.assign(mi.oh, m.oh);
        mi.lastSeen = sn.label;
        mi.closed = m.closed;
        mi.color = m.color || mi.color;
        if (!mi.owners.length || mi.owners[mi.owners.length - 1].owner !== m.owner)
          mi.owners.push({ owner: m.owner, at: sn.label });
      });
    });
    var minorList = Object.keys(minorInfo).map(function (k) {
      return minorInfo[k];
    });
    var nowMinors = {};
    (call(g, 'minors') || []).forEach(function (m) {
      nowMinors[s(m.$name())] = 1;
    });
    minorList.forEach(function (mi) {
      if (!nowMinors[mi.name]) mi.closed = true;
    });
    if (minorList.length) {
      minorList.forEach(function (mi) {
        Object.keys(mi.oh).forEach(function (l) {
          orKeys[l] = mi.oh[l].t * 100 + mi.oh[l].r;
        });
      });
      var orLabels2 = Object.keys(orKeys).sort(function (a, b) {
        return orKeys[a] - orKeys[b];
      });
      revenue = {
        labels: orLabels2,
        series: corps
          .map(function (c) {
            var mm = {};
            c.oh.forEach(function (o) {
              mm[o.label] = o;
            });
            return {
              name: c.name,
              color: c.color,
              values: orLabels2.map(function (l) {
                return mm[l] ? mm[l].revenue : null;
              }),
              kinds: orLabels2.map(function (l) {
                return mm[l] ? mm[l].kind : null;
              })
            };
          })
          .concat(
            minorList
              .filter(function (mi) {
                return Object.keys(mi.oh).length;
              })
              .map(function (mi) {
                return {
                  name: mi.name,
                  color: mi.color || '#9a9a9a',
                  dashed: true,
                  values: orLabels2.map(function (l) {
                    return mi.oh[l] ? mi.oh[l].revenue : null;
                  }),
                  kinds: orLabels2.map(function (l) {
                    return mi.oh[l] ? mi.oh[l].kind : null;
                  })
                };
              })
          )
      };
    }

    // Private companies: owner timeline from snapshots
    var compInfo = {};
    snaps.forEach(function (sn) {
      Object.keys(sn.companies).forEach(function (k) {
        var c = sn.companies[k];
        if (/^Pass \(\d+\)$/.test(c.name)) return; // auction pass tokens in some titles
        var ci =
          compInfo[k] ||
          (compInfo[k] = { sym: k, name: c.name, value: c.value, revenue: c.revenue, timeline: [], closedAt: null });
        var state = c.closed ? 'closed' : c.owner || 'bank';
        if (!ci.timeline.length || ci.timeline[ci.timeline.length - 1].owner !== state)
          ci.timeline.push({ owner: state, at: sn.label });
        if (c.closed && !ci.closedAt) ci.closedAt = sn.label;
        ci.value = c.value;
        ci.revenue = c.revenue;
        ci.desc = c.desc || ci.desc || '';
      });
    });
    var companyList = Object.keys(compInfo).map(function (k) {
      return compInfo[k];
    });

    // Trains & phases
    var depot = g.$depot();
    var all = depot.$trains();
    var upcoming = depot.$upcoming();
    var discarded = call(depot, 'discarded') || [];
    var upSet = new Set(upcoming),
      discSet = new Set(discarded);
    var groups = [],
      bySym = {};
    all.forEach(function (t) {
      var sym = s(call(t, 'sym')) || s(t.$name());
      var gr = bySym[sym];
      if (!gr) {
        var vars = call(t, 'variants');
        gr = bySym[sym] = {
          sym: sym,
          names: vars ? vars.$keys().map(s) : [s(t.$name())],
          price: num(t.$price()),
          rustsOn: s(call(t, 'rusts_on')),
          obsoleteOn: s(call(t, 'obsolete_on')),
          unlimited: false,
          total: 0,
          available: 0,
          pool: 0,
          owned: 0,
          rusted: 0,
          removed: 0,
          owners: {}
        };
        groups.push(gr);
      }
      gr.total++;
      if (bool(call(t, 'unlimited'))) gr.unlimited = true;
      var owner = call(t, 'owner');
      if (bool(call(t, 'rusted'))) gr.rusted++;
      else if (discSet.has(t)) gr.pool++;
      else if (upSet.has(t)) gr.available++;
      else if (owner && owner !== depot && rt(owner, 'name')) {
        gr.owned++;
        var on = s(owner.$name());
        gr.owners[on] = (gr.owners[on] || 0) + 1;
      } else gr.removed++;
    });
    var nextTrain = upcoming.length ? upcoming[0] : null;
    var phase = g.$phase();
    var phases = (call(phase, 'phases') || []).map(function (p) {
      var on = p['$[]']('on');
      on = nil(on) ? [] : Array.isArray(on) ? on.map(s) : [s(on)];
      var tl = p['$[]']('tiles');
      tl = nil(tl) ? [] : Array.isArray(tl) ? tl.map(s) : [s(tl)];
      return {
        name: s(p['$[]']('name')),
        on: on.filter(Boolean),
        trainLimit: s(p['$[]']('train_limit')),
        ors: s(p['$[]']('operating_rounds')),
        tiles: tl.filter(Boolean)
      };
    });
    var curPhase = s(phase.$name());
    // purchases until each later train type/phase trigger
    function untilTrigger(names) {
      for (var j = 0; j < upcoming.length; j++) {
        var t = upcoming[j];
        if (names.indexOf(s(t.$name())) >= 0 || names.indexOf(s(call(t, 'sym'))) >= 0) return j + 1; // the triggering purchase counts as 1
      }
      return -1;
    }
    var curIdx = phases.findIndex(function (p) {
      return p.name === curPhase;
    });
    phases.forEach(function (p, j) {
      p.status = j < curIdx ? 'past' : j === curIdx ? 'current' : 'future';
      p.inPurchases = p.status === 'future' && p.on.length ? untilTrigger(p.on) : null;
    });
    groups.forEach(function (gr) {
      gr.rustIn = gr.rustsOn ? untilTrigger([gr.rustsOn]) : -1;
      gr.obsIn = gr.obsoleteOn ? untilTrigger([gr.obsoleteOn]) : -1;
    });
    // trains at risk: owned trains whose rust trigger is still ahead
    var risk = [];
    corps.forEach(function (c) {
      var rustIn = c.trains.map(function (t) {
        return t.rustsOn ? untilTrigger([t.rustsOn]) : -1;
      });
      var safe = rustIn.filter(function (x) {
        return x < 0;
      }).length;
      var soonest = rustIn
        .filter(function (x) {
          return x >= 0;
        })
        .sort(function (a, b) {
          return a - b;
        })[0];
      c.rustIn = rustIn;
      // obsolete is not rust: the train is on its way out under the title's own rules
      c.obsIn = c.trains.map(function (t) {
        return t.obsoleteOn ? untilTrigger([t.obsoleteOn]) : -1;
      });
      c.trainless = c.trains.length === 0;
      c.needsTrains = c.trainless && c.oh.length === 0; // new company that has not operated yet
      c.allRustAt = safe === 0 && c.trains.length ? Math.max.apply(null, rustIn) : null;
      if (soonest != null)
        risk.push({
          corp: c.name,
          inPurchases: soonest,
          count: rustIn.filter(function (x) {
            return x === soonest;
          }).length,
          ofTotal: c.trains.length
        });
    });

    // ---------- Live-play helpers ----------------------------------------------------------
    var corpObj = {};
    g.$corporations().forEach(function (c) {
      corpObj[s(c.$name())] = c;
    });
    var playerCash = {};
    players.forEach(function (p) {
      playerCash[p.name] = p.cash;
    });
    var rShort = s(r.$class().$short_name());
    var isOR = rShort === 'OR',
      isSR = rShort === 'SR';

    // Cheapest train that can be bought from the bank right now (new or bank pool), and how each company could pay
    var cheapest = null;
    try {
      var mt = call(depot, 'min_depot_train'),
        mp = call(depot, 'min_depot_price');
      if (mt && mp != null) cheapest = { name: s(mt.$name()), price: num(mp), pool: discSet.has(mt) };
    } catch (e) {}
    if (!cheapest && nextTrain) cheapest = { name: s(nextTrain.$name()), price: num(nextTrain.$price()), pool: false };
    // Titles where a president never pays for a train (the 1817 family: a company without a train is liquidated instead)
    var noEbuy = false;
    try {
      noEbuy = s(g.$class().$const_get('MUST_BUY_TRAIN')) === 'never';
    } catch (eMb) {}
    corps.forEach(function (c) {
      if (!cheapest) {
        c.buy = null;
        return;
      }
      var pc = playerCash[c.president] || 0,
        gap = cheapest.price - c.cash;
      var full = c.trainLimit && c.trains.length >= c.trainLimit;
      c.buy =
        gap <= 0
          ? { kind: full ? 'full' : 'treasury' }
          : c.trainless && !noEbuy
            ? pc >= gap
              ? { kind: 'emergency', add: gap }
              : { kind: 'stuck', add: gap, shortAfter: gap - pc }
            : { kind: 'short', add: gap };
      c.buy.loanRoom = c.maxLoans > c.loans && (c.loans > 0 || rt(g, 'interest_owed')) ? c.maxLoans - c.loans : 0;
    });

    // Who acts, and the order of this round
    var acting = (call(g, 'active_players') || []).map(nameOf).filter(Boolean);
    var curEnt = nameOf(call(g, 'current_entity'));
    var eIdx = num(call(r, 'entity_index'));
    var order = (call(r, 'entities') || []).map(function (e, i) {
      var nm = nameOf(e);
      return {
        name: nm,
        color: corpColor[nm] || null,
        owner: corpObj[nm] ? nameOf(call(e, 'owner')) : '',
        state: finished ? 'done' : i < eIdx ? 'done' : i === eIdx ? 'current' : 'todo'
      };
    });
    var orsInSet = num(call(g, 'operating_rounds')) || num(call(phase, 'operating_rounds'));

    // Price preview: where the share price goes if the company pays out its last revenue, or withholds
    var divStep = findDivStep(r) || g.__xxDivStep || null;
    function previewSP(c, revenue) {
      try {
        var hsh = divStep.$share_price_change(c, revenue);
        if (nil(hsh)) return null;
        var dir = hsh.$fetch('share_direction', Opal.nil),
          times = hsh.$fetch('share_times', Opal.nil);
        var sp;
        if (nil(dir)) sp = call(c, 'share_price');
        else {
          var dd = Array.isArray(dir) ? dir : [dir],
            tm = Array.isArray(times) ? times : [times],
            dirs = [];
          dd.forEach(function (x, i) {
            for (var k = 0; k < (num(tm[i]) || 1); k++) dirs.push(x);
          });
          sp = g.$stock_market().$find_share_price(c, dirs);
        }
        if (nil(sp) || !sp) return null;
        var co = call(sp, 'coordinates');
        return { price: num(sp.$price()), pos: co && co.length ? [num(co[0]), num(co[1])] : null };
      } catch (e) {
        return null;
      }
    }
    function previewPrice(c, revenue) {
      var x = previewSP(c, revenue);
      return x ? x.price : null;
    }
    var market = corps
      .filter(function (c) {
        return !c.closed && c.price != null;
      })
      .map(function (c) {
        var co = corpObj[c.name];
        var ohs = c.oh.slice().sort(function (a, b) {
          return a.t * 100 + a.r - (b.t * 100 + b.r);
        });
        var last = ohs[ohs.length - 1],
          lastRun = null;
        for (var q = ohs.length - 1; q >= 0; q--)
          if (ohs[q].revenue > 0) {
            lastRun = ohs[q];
            break;
          }
        var dps = last
          ? last.kind === 'payout'
            ? last.revenue / c.totalShares
            : last.kind === 'half'
              ? last.revenue / 2 / c.totalShares
              : 0
          : null;
        // presidency: how close is the nearest challenger
        var holders = players.map(function (p) {
          var hh = curSnap ? (curSnap.hold[p.name] || {})[c.name] : null;
          return { name: p.name, pct: hh ? hh.pct : 0, pres: hh ? hh.pres : false };
        });
        var pres =
          holders.filter(function (x) {
            return x.pres;
          })[0] || null;
        var chal =
          holders
            .filter(function (x) {
              return !x.pres && x.pct > 0;
            })
            .sort(function (a, b) {
              return b.pct - a.pct;
            })[0] || null;
        var need = pres && chal ? Math.floor((pres.pct - chal.pct) / c.sharePct) + 1 : null;
        var done = order.filter(function (o) {
          return o.name === c.name;
        })[0];
        return {
          name: c.name,
          color: c.color,
          price: c.price,
          ipo: c.ipoShares,
          pool: c.marketShares,
          sharePct: c.sharePct,
          dps: dps,
          yield: dps != null && c.price ? (dps / c.price) * 100 : null,
          lastKind: last ? last.kind : null,
          estRevenue: lastRun ? lastRun.revenue : null,
          ifPay: divStep && lastRun && co ? previewPrice(co, lastRun.revenue) : null,
          ifHold: divStep && co ? previewPrice(co, 0) : null,
          ifPayPos: divStep && lastRun && co ? (previewSP(co, lastRun.revenue) || {}).pos || null : null,
          ifHoldPos: divStep && co ? (previewSP(co, 0) || {}).pos || null : null,
          orState: isOR && done ? done.state : null,
          pres: pres,
          chal: chal,
          need: need,
          canTake: need != null && need <= c.ipoShares + c.marketShares
        };
      });

    // Stock market grid: the engine's own cells, plus where each company stands (now, and at the end of each round)
    var grid = null,
      gridHist = [];
    try {
      var mk = g.$stock_market().$market(),
        gcells = [],
        gzones = {},
        gcols = 0;
      mk.forEach(function (row) {
        var rr = [];
        row.forEach(function (c) {
          if (nil(c)) {
            rr.push(null);
            return;
          }
          var tys = (call(c, 'types') || []).map(s).filter(Boolean);
          tys.forEach(function (ty) {
            gzones[ty] = 1;
          });
          rr.push({ p: num(c.$price()), t: tys, c: (call(c, 'corporations') || []).map(nameOf) });
        });
        gcols = Math.max(gcols, rr.length);
        gcells.push(rr);
      });
      var ghost = null;
      if (isOR && !finished && market.length) {
        var gm = market.filter(function (k) {
          return k.name === curEnt;
        })[0];
        if (gm && (gm.ifPayPos || gm.ifHoldPos))
          ghost = { corp: gm.name, color: gm.color, pay: gm.ifPayPos, hold: gm.ifHoldPos, rev: gm.estRevenue };
      }
      grid = { cells: gcells, cols: gcols, zones: Object.keys(gzones), ghost: ghost };
      // Where the price goes from each square, asked from the engine itself (right / left / up / down)
      try {
        var smk = g.$stock_market(),
          c0 = g.$corporations()[0];
        if (c0 && rt(smk, 'right'))
          gcells.forEach(function (row, ri) {
            row.forEach(function (cell, ci) {
              if (!cell) return;
              cell.mv = {};
              ['right', 'left', 'up', 'down'].forEach(function (dir) {
                try {
                  var co = smk['$' + dir](c0, [ri, ci]);
                  if (nil(co) || !co || co.length < 2) return;
                  var r2 = num(co[0]),
                    c2 = num(co[1]),
                    tc = gcells[r2] && gcells[r2][c2];
                  if (tc && (r2 !== ri || c2 !== ci)) cell.mv[dir] = tc.p;
                } catch (eD) {}
              });
            });
          });
      } catch (eM) {}
      gridHist = snaps.map(function (sn) {
        return { label: sn.label, pos: sn.pos || {} };
      });
    } catch (e) {
      grid = null;
    }

    // Bank & depot: trains still to come (in order), trains in the bank pool, shares in the IPO and the market
    var runs = function (arr) {
      var out = [];
      arr.forEach(function (t) {
        var nm = s(t.$name()),
          pr = num(t.$price()),
          lastR = out[out.length - 1];
        if (lastR && lastR.name === nm && lastR.price === pr) lastR.n++;
        else out.push({ name: nm, price: pr, n: 1 });
      });
      return out;
    };
    var bankInfo = {
      cash: num(g.$bank().$cash()),
      up: runs(upcoming),
      pool: runs(discarded),
      ipo: corps
        .filter(function (c) {
          return !c.closed && c.ipoShares > 0;
        })
        .map(function (c) {
          return { name: c.name, color: c.color, n: c.ipoShares, pct: c.sharePct };
        }),
      mpool: corps
        .filter(function (c) {
          return !c.closed && c.marketShares > 0;
        })
        .map(function (c) {
          return { name: c.name, color: c.color, n: c.marketShares, pct: c.sharePct };
        })
    };

    // Tile manifest: how many of each tile are left in the supply
    var tileInfo = null;
    try {
      var allT = call(g, 'all_tiles') || [],
        remT = call(g, 'tiles') || [];
      if (allT.length || remT.length) {
        var tt = {};
        var addT = function (arr, key) {
          arr.forEach(function (x) {
            var col = s(x.$color()),
              nm = s(x.$name()),
              kk = col + ':' + nm,
              o = tt[kk] || (tt[kk] = { color: col, name: nm, total: 0, left: 0, unl: false });
            o[key]++;
            if (bool(call(x, 'unlimited'))) o.unl = true;
          });
        };
        addT(allT, 'total');
        addT(remT, 'left');
        var phCols = (call(phase, 'tiles') || []).map(s);
        var byCol = {};
        Object.keys(tt).forEach(function (kk) {
          var o = tt[kk];
          if (o.total < o.left) o.total = o.left;
          (byCol[o.color] = byCol[o.color] || []).push(o);
        });
        var colOrder = ['yellow', 'green', 'brown', 'gray', 'grey', 'blue', 'red', 'purple'];
        var colKeys = Object.keys(byCol).sort(function (a, b) {
          var ia = colOrder.indexOf(a),
            ib = colOrder.indexOf(b);
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || (a < b ? -1 : 1);
        });
        tileInfo = {
          phaseColors: phCols,
          groups: colKeys.map(function (ck) {
            var items = byCol[ck].sort(function (a, b) {
              var na = parseInt(a.name, 10),
                nb = parseInt(b.name, 10);
              return (isNaN(na) ? 1e9 : na) - (isNaN(nb) ? 1e9 : nb) || (a.name < b.name ? -1 : 1);
            });
            return {
              color: ck,
              available: !phCols.length || phCols.indexOf(ck) >= 0,
              items: items,
              left: items.reduce(function (a, o) {
                return a + (o.unl ? 0 : o.left);
              }, 0)
            };
          })
        };
      }
    } catch (e) {
      tileInfo = null;
    }

    // Since your last move: everything logged after the last action by the player chosen under "I am"
    var recap = null,
      lastMineId = 0;
    try {
      var meN = myName(
          (raw.players || []).map(function (p) {
            return p.name;
          })
        ),
        meRaw = meN
          ? (raw.players || []).filter(function (p) {
              return p.name === meN;
            })[0]
          : null;
      if (meRaw) {
        var lastMine = 0;
        for (var ai = raw.actions.length - 1; ai >= 0; ai--)
          if (raw.actions[ai].user === meRaw.id) {
            lastMine = raw.actions[ai].id;
            break;
          }
        lastMineId = lastMine;
        if (lastMine) {
          var rl = [];
          for (var li = log.length - 1; li >= 0 && rl.length < 120; li--) {
            var aid = num(call(log[li], 'action_id'));
            if (aid <= lastMine) break;
            var lm = s(call(log[li], 'message'));
            if (lm) rl.push({ msg: lm, head: /^-- /.test(lm) });
          }
          recap = { since: lastMine, lines: rl, total: rl.length };
        }
      }
    } catch (e) {
      recap = null;
    }

    // Game log: the whole log split into rounds at the engine's own "-- ... Round ... --" headings
    var gameLog = null;
    try {
      var glR = [{ label: 'Start', lines: [] }],
        glMe = -1,
        plName = {};
      (raw.players || []).forEach(function (pp) {
        plName[pp.id] = pp.name;
      });
      var plNames = (raw.players || [])
          .map(function (pp) {
            return pp.name;
          })
          .filter(Boolean),
        curActor = '';
      for (var gi = 0; gi < log.length; gi++) {
        var gmsg = s(call(log[gi], 'message'));
        if (!gmsg) continue;
        var gid = num(call(log[gi], 'action_id'));
        if (/^-- /.test(gmsg) && /(Round|Auction|Draft)/i.test(gmsg) && !/^-- Phase/i.test(gmsg)) {
          glR.push({ label: gmsg.replace(/^-+\s*/, '').replace(/[\s-]+$/, ''), lines: [] });
          curActor = '';
          continue;
        }
        // who the line belongs to: a line that starts with a player's name, else the player whose turn the company is in
        var lineActor = '';
        for (var pi = 0; pi < plNames.length; pi++)
          if (gmsg.indexOf(plNames[pi] + ' ') === 0) {
            lineActor = plNames[pi];
            break;
          }
        if (lineActor) curActor = lineActor;
        else lineActor = /^-- /.test(gmsg) ? '' : curActor;
        glR[glR.length - 1].lines.push({ id: gid, msg: gmsg, head: /^-- /.test(gmsg), u: lineActor });
        if (lastMineId && gid > 0 && gid <= lastMineId) glMe = glR.length - 1;
      }
      if (!glR[0].lines.length && glR.length > 1) {
        glR.shift();
        if (glMe > 0) glMe--;
      }
      var glRun = 0,
        glCuts = glR.map(function (r3) {
          r3.lines.forEach(function (l3) {
            if (l3.id > glRun) glRun = l3.id;
          });
          return glRun;
        });
      gameLog = { rounds: glR, meRound: glMe, meId: lastMineId, cuts: glCuts };
    } catch (e) {
      gameLog = null;
    }

    // Routes & revenue: read from the engine's own "runs a <train> train for <revenue>: <stops>" lines, per round
    // The board as the engine lays it out (same grid maths as 18xx.games), for the route sketch
    var hexMap = null;
    try {
      var hxs = g.$hexes(),
        hl = [],
        lay = 'flat';
      var curTiles = [];
      try {
        var cph = call(g.$phase(), 'tiles') || [];
        curTiles = (Array.isArray(cph) ? cph : [cph]).map(s);
      } catch (eC) {}
      for (var hi = 0; hi < hxs.length; hi++) {
        var hx = hxs[hi],
          tl = hx.$tile(),
          cities = 0,
          towns = 0,
          offb = 0,
          tcolor = 'white',
          tname = '';
        try {
          cities = tl.$cities().length;
          towns = tl.$towns().length;
          offb = tl.$offboards().length;
          tcolor = s(tl.$color());
          tname = s(tl.$name());
        } catch (e5) {}
        lay = s(hx.$layout());
        // stops on this hex: kind, value now, station slots and who holds them (for the route and station explanations)
        var st = [];
        try {
          var revOf = function (pt) {
            var rv = call(pt, 'revenue');
            if (rv == null) return null;
            if (typeof rv === 'number') return rv;
            try {
              var ks = rv.$keys().map(s),
                want =
                  (curTiles || [])
                    .slice()
                    .reverse()
                    .filter(function (c) {
                      return ks.indexOf(c) >= 0;
                    })[0] || ks[ks.length - 1];
              return num(rv['$[]'](Opal.Symbol ? want : want)) || num(rv['$[]'](want));
            } catch (eR) {
              return null;
            }
          };
          tl.$cities().forEach(function (ct) {
            st.push({
              k: 'city',
              v: revOf(ct),
              slots: num(call(ct, 'normal_slots') || call(ct, 'slots')),
              tk: (ct.$tokens() || [])
                .map(function (t) {
                  var cp = t && !nil(t) ? call(t, 'corporation') : null;
                  return cp ? s(cp.$name()) : '';
                })
                .filter(Boolean)
            });
          });
          tl.$towns().forEach(function (tw) {
            st.push({ k: 'town', v: revOf(tw) });
          });
          tl.$offboards().forEach(function (ob) {
            st.push({ k: 'off', v: revOf(ob) });
          });
        } catch (eS) {}
        hl.push({
          id: s(hx.$id()),
          x: num(hx.$x()),
          y: num(hx.$y()),
          c: tcolor,
          t: tname,
          k: hexTokens(tl),
          city: cities,
          town: towns,
          off: offb,
          loc: s(call(hx, 'location_name') || ''),
          st: st
        });
      }
      if (hl.length) hexMap = { layout: lay, hexes: hl };
    } catch (e) {
      hexMap = null;
    }
    // Game info for the bottom card
    var info = null;
    try {
      var cfg0 = raw.settings || {},
        opt = cfg0.optional_rules;
      info = {
        stage: '',
        rules: Array.isArray(opt) ? opt.map(String) : opt ? String(opt).split(',') : [],
        players: (raw.players || []).length,
        async: !!cfg0.is_async,
        auto: cfg0.auto_routing ? String(cfg0.auto_routing) : '',
        pin: cfg0.pin ? String(cfg0.pin) : ''
      };
      try {
        info.stage = s(g.$class().$const_get('DEV_STAGE'));
      } catch (e6) {}
      try {
        info.rulesUrl = s(g.$class().$const_get('GAME_RULES_URL'));
      } catch (e7) {}
      try {
        info.wikiUrl = s(g.$class().$const_get('GAME_INFO_URL'));
      } catch (e8) {}
      ['rulesUrl', 'wikiUrl'].forEach(function (k) {
        if (info[k] && !/^https:\/\//.test(info[k])) info[k] = '';
      });
    } catch (e) {
      info = null;
    }
    // Replay frames: one per point on the value chart, with the board (tiles and tokens) at that moment
    var replay = null;
    try {
      var byLab = {};
      snaps.forEach(function (sn2) {
        byLab[sn2.label] = sn2;
      });
      replay = {
        labels: vh.labels.slice(),
        hx: vh.labels.map(function (l2) {
          return byLab[l2] ? byLab[l2].hx : null;
        })
      };
      if (
        !replay.hx.some(function (z) {
          return z;
        })
      )
        replay = null;
    } catch (e) {
      replay = null;
    }
    // The moves inside each replay frame, read from the log, so the replay can step one move at a time
    try {
      if (replay && gameLog) {
        var mapL = function (lab) {
          return String(lab)
            .replace(/^Operating Round /, 'OR ')
            .replace(/^Stock Round /, 'SR ')
            .replace(/ \(of \d+\)$/, '');
        };
        replay.ev = replay.labels.map(function (lab) {
          var evs = [];
          gameLog.rounds.forEach(function (rd) {
            if (mapL(rd.label) !== lab) return;
            rd.lines.forEach(function (ln) {
              var q = ln.msg,
                mm;
              if (
                (mm =
                  /^(.+?)(?: \([^)]*\))? (?:spends \D{0,3}\s?[\d,.]+ and )?lays tile #(\S+) with rotation \d+ on (\S+)/.exec(
                    q
                  ))
              )
                evs.push({ id: ln.id, msg: q, tile: { hex: mm[3], name: mm[2] } });
              else if ((mm = /^(.+?)(?: \([^)]*\))? places a token on (\S+)/.exec(q)))
                evs.push({ id: ln.id, msg: q, tok: { hex: mm[2], corp: mm[1] } });
              else if (/ runs an? .* train for /.test(q)) evs.push({ id: ln.id, msg: q, run: q.split(' runs')[0] });
              else if (/ buys an? \S+ train for /.test(q) || / (buys|sells) .*share/.test(q) || / pars /.test(q))
                evs.push({ id: ln.id, msg: q });
            });
          });
          return evs;
        });
      }
    } catch (e) {}
    var routeTable = [];
    try {
      if (gameLog)
        gameLog.rounds.forEach(function (rd3, ri3) {
          var byCorp = {},
            order = [];
          var get = function (n) {
            if (!byCorp[n]) {
              byCorp[n] = { corp: n, trains: [], total: null, kind: '', extra: [] };
              order.push(n);
            }
            return byCorp[n];
          };
          rd3.lines.forEach(function (ln) {
            var mm = /^(.+?) runs an? (.+?) train for (.+?): (.*)$/.exec(ln.msg);
            if (mm) {
              var cr = get(mm[1]);
              if (!cr.act && ln.id > 0) cr.act = ln.id;
              cr.trains.push({
                train: mm[2],
                rev: mm[3],
                stops: String(mm[4]).replace(/\s+\(([^()]+)\)\s*$/, ' + $1')
              });
              return;
            }
            mm = /^(.+?) runs for (.+?) and pays (.+)$/.exec(ln.msg);
            if (mm) {
              var c3 = get(mm[1]);
              c3.total = mm[2];
              c3.kind = 'pays ' + mm[3];
              return;
            }
            mm = /^(.+?) pays out (.+?) = (.+?) per share/.exec(ln.msg);
            if (mm) {
              var c4 = get(mm[1]);
              c4.total = mm[2];
              c4.kind = 'pays out ' + mm[3] + ' per share';
              return;
            }
            mm = /^(.+?) withholds (.+)$/.exec(ln.msg);
            if (mm) {
              var c5 = get(mm[1]);
              if (!c5.total) {
                c5.total = mm[2];
                c5.kind = 'withholds';
              } else c5.kind += ' · keeps ' + mm[2];
              return;
            }
            mm = /^(.+?) does not run$/.exec(ln.msg);
            if (mm) {
              get(mm[1]).kind = 'does not run';
              return;
            }
            mm = /^(.+?) receives (.+?) additional revenue/.exec(ln.msg);
            if (mm && byCorp[mm[1]]) byCorp[mm[1]].extra.push(mm[2]);
          });
          if (order.length)
            routeTable.push({
              round: ri3,
              label: rd3.label,
              corps: order.map(function (n) {
                return byCorp[n];
              })
            });
        });
      // compare with the same company's previous run: same route again? more or less revenue?
      var lastRun = {},
        numOf = function (t) {
          var m2 = String(t || '')
            .replace(/,/g, '')
            .match(/-?\d+(\.\d+)?/);
          return m2 ? parseFloat(m2[0]) : null;
        };
      routeTable.forEach(function (R2) {
        R2.corps.forEach(function (c) {
          c.totalN = numOf(c.total);
          if (!c.trains.length) return;
          var pv = lastRun[c.corp];
          if (pv) {
            c.delta = c.totalN != null && pv.totalN != null ? c.totalN - pv.totalN : null;
            var keys = {};
            pv.trains.forEach(function (t) {
              keys[t.train + '|' + t.stops] = 1;
            });
            c.trains.forEach(function (t) {
              t.same = !!keys[t.train + '|' + t.stops];
            });
          }
          lastRun[c.corp] = c;
        });
      });
    } catch (e) {
      routeTable = [];
    }

    // Which company a closed one went into: read from the engine's own log lines
    try {
      if (gameLog) {
        var tkNames = ticker.map(function (t) {
          return t.name;
        });
        var tkBy = {};
        ticker.forEach(function (t) {
          tkBy[t.name] = t;
        });
        var pickName = function (txt) {
          for (var q = 0; q < tkNames.length; q++) if (txt === tkNames[q]) return tkNames[q];
          return null;
        };
        gameLog.rounds.forEach(function (rd2) {
          rd2.lines.forEach(function (ln) {
            var mm = /^(.+?) \(non-survivor\) will merge into (.+?) \(survivor\)/.exec(ln.msg);
            if (mm && pickName(mm[1]) && pickName(mm[2])) {
              tkBy[mm[1]].into = mm[2];
              tkBy[mm[1]].how = 'merged into';
              return;
            }
            mm = /^(.+?) merges with (.+?) at share price/.exec(ln.msg);
            if (mm && pickName(mm[1]) && pickName(mm[2])) {
              tkBy[mm[2]].into = mm[1];
              tkBy[mm[2]].how = 'merged into';
              return;
            }
            mm = /^(.+?) (?:acquires|absorbs|takes over) (.+?)(?: receiving|,| for |$)/.exec(ln.msg);
            if (mm && pickName(mm[1]) && pickName(mm[2]) && tkBy[mm[2]].closed) {
              tkBy[mm[2]].into = mm[1];
              tkBy[mm[2]].how = 'acquired by';
            }
          });
        });
      }
    } catch (e) {}

    // Train rush: could the companies still to act buy enough trains to trigger the next phase?
    var rush = null;
    var nPh = phases.filter(function (p) {
      return p.status === 'future' && p.inPurchases > 0;
    })[0];
    if (nPh && !finished) {
      var costs = upcoming.slice(0, nPh.inPurchases).map(function (t) {
        return num(t.$price());
      });
      var buyers = isOR
        ? order
            .filter(function (o) {
              return o.state !== 'done';
            })
            .map(function (o) {
              return o.name;
            })
        : corps.map(function (c) {
            return c.name;
          });
      var left = costs.slice(),
        bought = 0,
        cashTotal = 0,
        who = [];
      buyers.forEach(function (bn) {
        var c = corps.filter(function (x) {
          return x.name === bn;
        })[0];
        if (!c) return;
        var cash = c.cash,
          room = c.trainLimit ? c.trainLimit - c.trains.length : 1,
          n = 0;
        cashTotal += cash;
        while (room > 0 && left.length && cash >= left[0]) {
          cash -= left.shift();
          room--;
          bought++;
          n++;
        }
        if (n) who.push(bn + (n > 1 ? '×' + n : ''));
      });
      var rustHit = groups
        .filter(function (gr) {
          return gr.owned && gr.rustIn === nPh.inPurchases;
        })
        .map(function (gr) {
          return gr.sym;
        });
      var obsHit = groups
        .filter(function (gr) {
          return gr.owned && gr.obsIn === nPh.inPurchases;
        })
        .map(function (gr) {
          return gr.sym;
        });
      rush = {
        phase: nPh.name,
        need: nPh.inPurchases,
        cost: costs.reduce(function (a, b) {
          return a + b;
        }, 0),
        cash: cashTotal,
        bought: bought,
        possible: bought >= nPh.inPurchases,
        who: who,
        rust: rustHit,
        obsolete: obsHit,
        scope: isOR ? 'companies still to operate this OR' : 'all companies'
      };
    }

    // Game end: the title's own end conditions, plus a bank estimate from the recent pace
    var endInfo = { conditions: [], triggered: null, bankORs: null, bankDrop: null };
    try {
      var gec = g.$class().$const_get('GAME_END_CHECK');
      var reasonTxt = {},
        evTxt = {};
      try {
        g.$class()
          .$const_get('GAME_END_REASONS_TEXT')
          .$to_a()
          .forEach(function (kv) {
            reasonTxt[s(kv[0])] = s(kv[1]);
          });
      } catch (e1) {}
      try {
        g.$class()
          .$const_get('EVENTS_TEXT')
          .$to_a()
          .forEach(function (kv) {
            evTxt[s(kv[0])] = (kv[1] || []).map(s);
          });
      } catch (e2) {}
      var upEv = upcoming.map(function (t3) {
        try {
          return (t3.$events() || []).map(function (h3) {
            return s(h3['$[]']('type'));
          });
        } catch (e3) {
          return [];
        }
      });
      if (!nil(gec))
        gec.$to_a().forEach(function (kv) {
          var key = s(kv[0]),
            cnd = {
              key: key,
              reason: key.replace(/_/g, ' '),
              text: reasonTxt[key] || '',
              timing: s(kv[1])
                .replace(/_/g, ' ')
                .replace(/\bor\b/g, 'OR'),
              via: null
            };
          for (var ui = 0; ui < upcoming.length && !cnd.via; ui++)
            upEv[ui].forEach(function (ty) {
              if (!cnd.via && ty.indexOf(key + '_') === 0)
                cnd.via = { train: s(upcoming[ui].$name()), away: ui + 1, ev: (evTxt[ty] || [])[1] || '' };
            });
          if (!cnd.via && key === 'final_train' && upcoming.length)
            cnd.via = { train: s(upcoming[upcoming.length - 1].$name()), away: upcoming.length, ev: '' };
          endInfo.conditions.push(cnd);
        });
      var trig = call(g, 'game_end_check');
      if (trig && trig.length)
        endInfo.triggered = {
          reason: s(trig[0]).replace(/_/g, ' '),
          timing: s(trig[1])
            .replace(/_/g, ' ')
            .replace(/\bor\b/g, 'OR')
        };
    } catch (e) {}
    if (info)
      info.ends = endInfo.conditions.map(function (c4) {
        var t4 = String(c4.text || c4.reason || '');
        return t4.charAt(0).toUpperCase() + t4.slice(1) + ' (' + c4.timing + ')';
      });
    var orSnaps = snaps.filter(function (sn) {
      return /^OR /.test(sn.label) && sn.bank != null;
    });
    if (
      orSnaps.length >= 2 &&
      endInfo.conditions.some(function (c) {
        return c.reason === 'bank';
      })
    ) {
      var k0 = Math.max(0, orSnaps.length - 3),
        span = orSnaps.length - 1 - k0;
      var drop = (orSnaps[k0].bank - orSnaps[orSnaps.length - 1].bank) / span;
      var bankNow = num(g.$bank().$cash());
      if (drop > 0 && bankNow > 0) {
        endInfo.bankDrop = drop;
        endInfo.bankORs = bankNow / drop;
      }
    }

    // Certificate limit: room per player is in the standings; note when the limit last changed
    var certNote = null;
    for (var ci2 = snaps.length - 1; ci2 > 0; ci2--) {
      if (snaps[ci2].certLimit && snaps[ci2 - 1].certLimit && snaps[ci2].certLimit !== snaps[ci2 - 1].certLimit) {
        certNote = { from: snaps[ci2 - 1].certLimit, to: snaps[ci2].certLimit, at: snaps[ci2].label };
        break;
      }
    }

    // Loans and interest (1817 family)
    var loanInfo = null;
    if (
      corps.some(function (c) {
        return c.loans > 0;
      }) ||
      rt(g, 'interest_owed')
    ) {
      loanInfo = {
        rate: num(call(g, 'interest_rate')),
        future: rt(g, 'future_interest_rate') ? num(call(g, 'future_interest_rate')) : null,
        value: num(call(g, 'loan_value')),
        total: corps.reduce(function (a, c) {
          return a + c.loans;
        }, 0),
        owed: corps.reduce(function (a, c) {
          return a + c.interestOwed;
        }, 0)
      };
      try {
        var ich = call(g, 'interest_change');
        if (ich && ich[0])
          loanInfo.change = ich[0].map(function (x) {
            return {
              text: s(x[0]).replace(/\b(\d+) more loan(?!s)/, function (q, n) {
                return n + ' more loan' + (n === '1' ? '' : 's');
              }),
              rate: num(x[1])
            };
          });
      } catch (eIc) {}
    }
    var deal = null;
    try {
      deal = dealInfo(g, r, corps, log, finished, loanInfo);
    } catch (eDl) {
      deal = null;
    }
    var exportsTrain = false;
    try {
      var tln = call(g, 'timeline');
      exportsTrain = !!(
        tln &&
        tln.some &&
        tln.some(function (x) {
          return /export/i.test(s(x));
        })
      );
    } catch (eTl) {}

    // Data cards (0.15): track spending, money sources, valuation, train purchases, key moments, score range
    var analysis = null;
    try {
      analysis = analyse(gameLog, routeTable, vh, players, ticker, snaps, endInfo, finished);
    } catch (eAn) {
      analysis = null;
    }

    // What just happened: the latest log lines
    var feed = [];
    for (var fi = log.length - 1; fi >= 0 && feed.length < 14; fi--) {
      var fm = s(call(log[fi], 'message'));
      if (!fm) continue;
      feed.push({ id: num(call(log[fi], 'action_id')), msg: fm, head: /^-- /.test(fm) });
    }

    // What the rules allow right now: the active step of the round and its action types for the acting entity
    var turn = null;
    try {
      if (!finished) {
        var ent = call(g, 'current_entity'),
          ast = call(r, 'active_step');
        var stepName = function (st) {
          return s(st.$class().$name()).split('::').pop();
        };
        var acts = ent
          ? (call(r, 'actions_for', ent) || (ast ? call(ast, 'actions', ent) : null) || []).map(s).filter(Boolean)
          : [];
        acts = acts.filter(function (a, i) {
          return acts.indexOf(a) === i;
        });
        var desc = ast ? s(call(ast, 'description')) : '';
        var steps = (call(r, 'steps') || []).map(function (st) {
          return {
            name: stepName(st),
            desc: s(call(st, 'description')),
            blocks: bool(call(st, 'blocks?')),
            passed: bool(call(st, 'passed?')),
            acts: ent ? (call(st, 'actions', ent) || []).length : 0
          };
        });
        var entType = ent
          ? corpObj[nameOf(ent)]
            ? 'corporation'
            : rt(ent, 'player?') && bool(ent['$player?']())
              ? 'player'
              : 'other'
          : '';
        turn = {
          entity: nameOf(ent),
          entType: entType,
          step: ast ? stepName(ast) : '',
          desc: desc,
          actions: acts,
          steps: steps,
          owner: entType === 'corporation' ? nameOf(call(ent, 'owner')) : ''
        };
      }
    } catch (eT) {
      turn = null;
    }

    var live = {
      turn: turn,
      isOR: isOR,
      isSR: isSR,
      acting: acting,
      current: curEnt,
      order: order,
      orNum: isOR ? num(call(r, 'round_num')) : null,
      orsInSet: orsInSet,
      priority: nameOf(call(g, 'priority_deal_player')),
      market: market,
      rush: rush,
      end: endInfo,
      hasPreview: !!divStep
    };

    // Title primer: a few of the title's own constants, asked from the engine (each one may be missing in a title)
    var primer = null;
    try {
      var K = g.$class(),
        kget = function (n) {
          try {
            var v = K.$const_get(n);
            return nil(v) ? null : v;
          } catch (eK) {
            return null;
          }
        };
      var hashAt = function (h, k) {
        try {
          var v = h['$[]'](k);
          return nil(v) ? null : v;
        } catch (eH) {
          return null;
        }
      };
      var np = players.length,
        sc = kget('STARTING_CASH'),
        cl = kget('CERT_LIMIT');
      primer = {
        designer: s(kget('GAME_DESIGNER') || ''),
        publisher: s(kget('GAME_PUBLISHER') || ''),
        location: s(kget('GAME_LOCATION') || ''),
        bank: num(kget('BANK_CASH')),
        bankUnlimited: s(kget('BANK_CASH') || '') === 'unlimited',
        turnSellLimit: num(kget('TURN_SELL_LIMIT')) || null,
        startCash: sc ? num(typeof sc === 'number' ? sc : hashAt(sc, np)) : null,
        certLimit: cl ? (typeof cl === 'number' ? cl : num(hashAt(cl, np))) : null,
        capitalization: s(kget('CAPITALIZATION') || ''),
        sellAfter: s(kget('SELL_AFTER') || ''),
        sellBuyOrder: s(kget('SELL_BUY_ORDER') || ''),
        sellMovement: s(kget('SELL_MOVEMENT') || ''),
        poolLimit: num(kget('MARKET_SHARE_LIMIT')),
        mustBuyTrain: s(kget('MUST_BUY_TRAIN') || ''),
        homeToken: s(kget('HOME_TOKEN_TIMING') || ''),
        corps: g.$corporations().map(function (c) {
          return { name: s(c.$name()), full: s(call(c, 'full_name') || ''), color: s(call(c, 'color') || '') };
        }),
        companies: (call(g, 'companies') || []).map(function (c) {
          return {
            sym: s(call(c, 'sym') || c.$name()),
            name: s(c.$name()),
            value: num(call(c, 'value')),
            revenue: num(call(c, 'revenue')),
            desc: s(call(c, 'desc') || '')
          };
        }),
        minors: (call(g, 'minors') || []).length,
        hasLoans: corps.some(function (c) {
          return c.maxLoans > 0;
        })
      };
    } catch (eP0) {
      primer = null;
    }

    // Turn pacing: time between moves, from the timestamps the site stores with each action
    var pacing = null;
    try {
      var byUid = {};
      (raw.players || []).forEach(function (rp) {
        byUid[rp.id] = rp.name;
      });
      var presOf = {};
      corps.forEach(function (c) {
        presOf[c.name] = c.president;
      });
      var tOf = function (a) {
        var v = a.created_at;
        if (v == null) return null;
        if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
        var t = Date.parse(v);
        return isNaN(t) ? null : t;
      };
      var timedActs = raw.actions.filter(function (a) {
        return a.type !== 'message' && tOf(a) != null;
      });
      if (timedActs.length > 3) {
        var per = {},
          turns = [],
          curTurn = null,
          prevT = tOf(timedActs[0]);
        players.forEach(function (p) {
          per[p.name] = { name: p.name, idx: p.idx, turns: 0, total: 0, times: [], longest: 0 };
        });
        timedActs.slice(1).forEach(function (a) {
          var t = tOf(a),
            who =
              a.user != null && byUid[a.user]
                ? byUid[a.user]
                : a.entity_type === 'player'
                  ? a.entity
                  : presOf[a.entity];
          var gap = Math.max(0, t - prevT);
          prevT = t;
          if (!who || !per[who]) return;
          if (!curTurn || curTurn.who !== who) {
            curTurn = { who: who, time: 0 };
            turns.push(curTurn);
            per[who].turns++;
          }
          curTurn.time += gap;
          per[who].total += gap;
        });
        turns.forEach(function (tn) {
          per[tn.who].times.push(tn.time);
          per[tn.who].longest = Math.max(per[tn.who].longest, tn.time);
        });
        var med = function (a) {
          if (!a.length) return 0;
          var b = a.slice().sort(function (x, y) {
            return x - y;
          });
          return b[Math.floor(b.length / 2)];
        };
        var firstT = tOf(timedActs[0]),
          lastT = tOf(timedActs[timedActs.length - 1]);
        pacing = {
          rows: Object.keys(per)
            .map(function (k) {
              var x = per[k];
              x.median = med(x.times);
              return x;
            })
            .filter(function (x) {
              return x.turns;
            }),
          span: lastT - firstT,
          last: lastT,
          start: firstT
        };
      }
    } catch (eP) {
      pacing = null;
    }

    var notes = cfg.notes ? cfg.notes(g) : [];
    botPlayers.forEach(function (bp) {
      var hh = curSnap && curSnap.hold[bp.name] ? curSnap.hold[bp.name] : {},
        parts = Object.keys(hh).map(function (cn) {
          return cn + ' ' + hh[cn].pct + '%';
        });
      notes.push(
        bp.name +
          ' is not a player and is left out of the standings (cash ' +
          money(bp.cash) +
          (parts.length ? ', holds ' + parts.join(', ') : '') +
          ').'
      );
    });
    return {
      id: raw.id,
      title: raw.title,
      status: raw.status,
      finished: finished,
      description: raw.description,
      roundLabel: roundLabel,
      phase: curPhase,
      trainLimit: s(call(phase, 'train_limit', corpObjs[0])) || '',
      bank: num(g.$bank().$cash()),
      money: money,
      actions: raw.actions.length,
      players: players,
      valueHistory: vh,
      corps: corps,
      revenue: revenue,
      prices: prices,
      trainGroups: groups,
      phases: phases,
      risk: risk,
      ticker: ticker,
      portfolio: portfolio,
      holdings: holdings,
      minors: minorList,
      companies: companyList,
      snapErr: SNAP && SNAP.err,
      nextTrain: nextTrain
        ? { name: s(nextTrain.$name()), sym: s(call(nextTrain, 'sym')), price: num(nextTrain.$price()) }
        : null,
      upcomingCount: upcoming.length,
      notes: notes,
      pacing: pacing,
      primer: primer,
      updated: new Date(),
      live: live,
      feed: feed,
      certNote: certNote,
      loanInfo: loanInfo,
      deal: deal,
      exportsTrain: exportsTrain,
      noEbuy: noEbuy,
      debt: debtHist,
      cheapest: cheapest,
      events: events,
      info: info,
      replay: replay,
      grid: grid,
      gridHist: gridHist,
      bank2: bankInfo,
      tiles: tileInfo,
      recap: recap,
      gameLog: gameLog,
      routes: routeTable,
      analysis: analysis,
      hexMap: hexMap,
      pin: raw.settings && raw.settings.pin ? String(raw.settings.pin) : ''
    };
  }

  // ---------- Rendering -------------------------------------------------------------------
  var DARKVARS =
    '--surface-0:#121211;--surface-1:#1a1a19;--text-primary:#f0efec;--text-secondary:#c3c2b7;--text-muted:#8f8e86;--grid:#2c2c2a;--border:#33332f;--good:#4cc36b;--warn:#e0a020;--crit:#ef6b6b;--accent:#3987e5;color-scheme:dark';
  var CSS = [
    ':root{--surface-0:#e7e6dc;--surface-1:#f1f0e7;--text-primary:#0b0b0b;--text-secondary:#4d4d46;--text-muted:#74746b;--grid:#d9d8cc;--border:#cdccbf;--good:#1a7f37;--warn:#b26b00;--crit:#c62828;--accent:#2a78d6;color-scheme:light}',
    '@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){' + DARKVARS + '}}',
    ':root[data-theme="dark"]{' + DARKVARS + '}',
    ':root[data-contrast="high"]{--text-secondary:var(--text-primary);--grid:#6b6a64;--border:#8a8980}:root[data-contrast="high"][data-theme="dark"]{--text-muted:#c9c8bf;--surface-0:#000;--surface-1:#0d0d0c}:root[data-contrast="high"][data-theme="light"]{--text-muted:#3d3d38;--surface-0:#fff;--surface-1:#fff}:root[data-contrast="high"] .card{border-width:2px}',
    '#keys{position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center}#keys>div{background:var(--surface-1);border:1px solid var(--border);border-radius:12px;padding:16px 20px;max-width:420px;width:92%;box-shadow:0 8px 30px rgba(0,0,0,.4)}#keys table{width:100%}#keys td{text-align:left;border:0;padding:3px 6px;font-weight:400}#keys kbd{display:inline-block;min-width:22px;text-align:center;padding:1px 6px;border:1px solid var(--border);border-bottom-width:2px;border-radius:5px;font:600 12px system-ui;background:var(--surface-0)}',
    'ul.wo{margin:0;padding:0;list-style:none}ul.wo li{padding:4px 0 4px 10px;border-left:3px solid var(--border);margin:0 0 4px;font-size:12.5px}ul.wo li.wo1{border-left-color:var(--accent)}ul.wo li.wo2{border-left-color:var(--warn)}ul.wo li.wo3{border-left-color:var(--crit);background:color-mix(in srgb,var(--crit) 10%,transparent)}h3.rh{font-size:12px;margin:10px 0 4px;color:var(--text-secondary)}h3.rh:first-of-type{margin-top:4px}',
    '.mkinfo{margin:6px 0 0;padding:6px 9px;border:1px solid var(--grid);border-radius:8px;font-size:12px;min-height:20px;color:var(--text-secondary)}.mkinfo b{color:var(--text-primary)}.mk .mc{cursor:help}.mk .mc.sel{outline:2px solid var(--accent);outline-offset:-2px}',
    '.xi{font:inherit;font-size:11px;line-height:1;padding:0 2px;margin-left:3px;border:0;background:none;color:var(--accent);cursor:pointer;vertical-align:1px}.xi:hover{text-decoration:underline}',
    '#xpop{position:fixed;z-index:60;background:var(--surface-1);border:1px solid var(--accent);border-radius:10px;padding:10px 12px;box-shadow:0 8px 24px rgba(0,0,0,.35);font-size:12.5px}#xpop p{margin:6px 0;color:var(--text-secondary);line-height:1.45}#xpop .xb{font-size:11.5px}',
    '#gloss{position:fixed;inset:0;z-index:55;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding:30px 10px}#gloss>div{background:var(--surface-1);border:1px solid var(--border);border-radius:12px;padding:14px 16px;width:min(560px,100%);max-height:calc(100vh - 60px);display:flex;flex-direction:column}#gloss .gh2{display:flex;justify-content:space-between;align-items:center}#gloss input{font:inherit;padding:5px 8px;border:1px solid var(--border);border-radius:6px;background:var(--surface-0);color:var(--text-primary);margin-top:8px}#gloss .gll{overflow:auto;margin-top:4px}#gloss .gi{padding:7px 2px;border-bottom:1px solid var(--grid)}#gloss .gi p{margin:3px 0 0;color:var(--text-secondary);font-size:12.5px;line-height:1.45}#gloss .gi.hl{background:color-mix(in srgb,var(--accent) 14%,transparent)}#gloss a{color:var(--accent)}',
    '.rbanner{margin:0 0 12px;padding:8px 12px;border:1px solid color-mix(in srgb,var(--accent) 55%,var(--border));background:color-mix(in srgb,var(--accent) 9%,var(--surface-1));border-radius:10px;font-size:13px;line-height:1.5}',
    '.steps{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin:2px 0}.stp{border:1px solid var(--border);border-radius:99px;padding:1px 9px;font-size:12px;color:var(--text-muted)}.stp.done{opacity:.55;text-decoration:line-through}.stp.cur{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 18%,transparent);color:var(--text-primary);font-weight:650}.sar{color:var(--text-muted);font-size:11px}',
    '.redflag,.redflag td{outline:2px solid var(--crit);outline-offset:-2px;background:color-mix(in srgb,var(--crit) 10%,transparent)!important}',
    '#learn{position:fixed;inset:0;z-index:55;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding:24px 10px}#learn>div{background:var(--surface-1);border:1px solid var(--border);border-radius:12px;padding:14px 16px;width:min(720px,100%);max-height:calc(100vh - 48px);display:flex;flex-direction:column}#learn .gh2{display:flex;justify-content:space-between;align-items:center}#learn .lb{overflow:auto;font-size:12.5px;line-height:1.45}#learn a{color:var(--accent)}#learn .lb p{margin:4px 0 8px}',
    '.ccards{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}.ccard{border:1px solid var(--grid);border-radius:10px;padding:9px 11px}.ccard.hl{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}.ccard p{color:var(--text-secondary);margin:6px 0 0!important}.csvg{display:block;width:100%;max-width:320px;height:auto;margin-top:6px}',
    '.rpcap{margin:0 0 8px;padding:7px 10px;border:1px solid color-mix(in srgb,var(--accent) 55%,var(--border));background:color-mix(in srgb,var(--accent) 9%,var(--surface-1));border-radius:8px;font-size:12.5px;line-height:1.45}.rpcap .rcb{float:right;margin-left:8px}.rpcap button[disabled]{opacity:.4;cursor:default}',
    '.tourhl{outline:3px solid var(--accent)!important;outline-offset:2px;border-radius:10px}#tour{position:fixed;left:0;right:0;bottom:12px;z-index:65;display:flex;justify-content:center;pointer-events:none}#tour>div{pointer-events:auto;background:var(--surface-1);border:1px solid var(--accent);border-radius:12px;padding:10px 14px;width:min(460px,94%);box-shadow:0 8px 28px rgba(0,0,0,.45);font-size:13px}#tour p{margin:6px 0 8px;color:var(--text-secondary);line-height:1.45}#tour .grow{flex:1}',
    '#xpop table{margin:6px 0}#xpop .tot td{font-weight:650}ul.feed li{cursor:default}:root[data-learn] ul.feed li:not(.head){cursor:help}:root[data-learn] ul.feed li:not(.head):hover{background:color-mix(in srgb,var(--accent) 8%,transparent)}',
    '.foltag{font-size:10.5px;font-weight:600;color:var(--accent);border:1px solid color-mix(in srgb,var(--accent) 50%,transparent);border-radius:99px;padding:0 6px;margin-left:6px;vertical-align:middle}',
    '*{box-sizing:border-box}body{margin:0;background:var(--surface-0);color:var(--text-primary);font:13px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
    '.hr3{display:flex;align-items:center;gap:8px;margin-top:6px;padding:4px 8px;border-radius:8px;font-size:12px;color:var(--text-secondary);border:1px solid var(--grid)}.hr3 input{flex:1;min-width:80px}.hr3.on{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,transparent);color:var(--text)}.hr3 b{white-space:nowrap}.tt-note{color:var(--text-muted)}',
    'header{position:sticky;top:0;z-index:5;background:var(--surface-1);border-bottom:1px solid var(--border);padding:7px 14px}',
    '.ab{color:var(--text-muted);font-size:11.5px;line-height:1.5;border-top:1px solid var(--border);padding-top:6px;margin-top:2px}.ab a{color:inherit}.hr1{display:flex;flex-wrap:wrap;gap:4px 14px;align-items:center}.hr1 .grow{flex:1}.hr2{color:var(--text-muted);font-size:11.5px;margin-top:3px}header.compact .hr2{display:none}',
    'header h1{font-size:15px;margin:0;font-weight:650}header .kv{color:var(--text-secondary)}header .kv b{color:var(--text-primary);font-weight:600}',
    '.tb{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.ib{font:inherit;font-size:14px;line-height:1;padding:4px 8px;border:1px solid var(--border);background:var(--surface-0);color:var(--text-primary);border-radius:6px;cursor:pointer;list-style:none}.ib:hover{border-color:var(--accent)}summary.ib::-webkit-details-marker{display:none}',
    '.menu{position:relative}.mp2{position:absolute;right:0;top:calc(100% + 6px);z-index:10;min-width:240px;background:var(--surface-1);border:1px solid var(--border);border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.3);padding:8px;display:flex;flex-direction:column;gap:8px;font-size:12px}',
    '.mp2 button{font:inherit;font-size:12px;padding:4px 9px;border:1px solid var(--border);background:var(--surface-0);color:var(--text-primary);border-radius:6px;cursor:pointer}.mp2 input{font:inherit;font-size:12px;padding:3px 6px;border:1px solid var(--border);border-radius:6px;background:var(--surface-0);color:var(--text-primary)}',
    '.upd{color:var(--warn);font-weight:600}@media (max-width:1000px){.kv.opt{display:none}}',
    'main{padding:10px 12px}.gb{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(min(440px,100%),1fr));align-items:stretch}.card.collapsed{align-self:start}',
    '.grp{margin:0 0 14px}.gh{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:700;letter-spacing:.02em;color:var(--text-primary);padding:6px 4px;margin:0 0 6px;border-bottom:1px solid var(--border);cursor:pointer;user-select:none;scroll-margin-top:84px}.gh .gn{font-weight:400;color:var(--text-muted)}.gh:hover{color:var(--accent)}.grp.gcol>.gb{display:none}',
    '#jump{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;margin:6px 0 0}#jump .sb{font-size:12px;display:inline-flex;align-items:center;gap:4px}#jump .sb b{font-variant-numeric:tabular-nums}#jump .jg{margin-left:auto;display:inline-flex;flex-wrap:wrap;gap:4px}#jump .jg button{font:inherit;font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--border);background:none;color:var(--text-secondary);cursor:pointer}#jump .jg button:hover{border-color:var(--accent);color:var(--accent)}',
    'body{font-variant-numeric:tabular-nums}.tw thead th{position:sticky;top:0;background:var(--surface-1);z-index:1}.mtabs{margin:0 0 8px}.mpane[hidden]{display:none}.sinfo{font-size:11px}',
    '.card{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:12px 14px;min-width:0}.card.wide{grid-column:1/-1}',
    '.tw th{white-space:normal;vertical-align:bottom}table.tight th,table.tight td{padding-left:4px;padding-right:4px}.tw{overflow-x:auto}.card h2{font-size:13px;margin:0 0 2px;font-weight:650}.card .sub{color:var(--text-muted);font-size:12px;margin:0 0 8px}',
    'table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{padding:4px 8px;text-align:right;border-bottom:1px solid var(--grid);white-space:nowrap}th{font-weight:600;color:var(--text-secondary);font-size:12px}th:first-child,td:first-child{text-align:left}',
    '.sw{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px;box-shadow:0 0 0 1px rgba(0,0,0,.25)}',
    '.legend{display:flex;flex-wrap:wrap;gap:4px 14px;margin:0 0 6px;color:var(--text-secondary);font-size:12px}.legend span{cursor:default}',
    '.chart{position:relative}.chart svg{display:block;width:100%;height:auto;overflow:visible}',
    '.tip{position:absolute;pointer-events:none;background:var(--surface-1);border:1px solid var(--border);border-radius:8px;padding:6px 9px;font-size:12px;box-shadow:0 4px 14px rgba(0,0,0,.18);display:none;z-index:3;min-width:130px}',
    '.tip .t{font-weight:650;margin-bottom:3px}.tip .r{display:flex;justify-content:space-between;gap:12px}.tip .r span:last-child{font-variant-numeric:tabular-nums}',
    '.bar{height:8px;border-radius:4px;background:var(--grid);overflow:hidden;display:flex;gap:2px}.bar i{display:block;height:100%}',
    '.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid var(--border);color:var(--text-secondary)}',
    '.pill.cur{background:var(--accent);border-color:var(--accent);color:#fff}.pill.past{opacity:.5}',
    '.st-good{color:var(--good)}.st-warn{color:var(--warn)}.st-crit{color:var(--crit)}',
    '.phases{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 10px}.phase{border:1px solid var(--border);border-radius:8px;padding:5px 9px;min-width:72px}',
    '.phase.current{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}.phase.past{opacity:.45}.phase .n{font-weight:700}.phase .d{font-size:11px;color:var(--text-muted)}',
    '.tiles{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:6px}.tile{flex:1 1 120px;border:1px solid var(--grid);border-radius:8px;padding:8px 10px}.tile .l{font-size:11px;color:var(--text-muted)}.tile .v{font-size:20px;font-weight:650;font-variant-numeric:tabular-nums}',
    '.notes{color:var(--text-muted);font-size:12px;margin:6px 0 0;padding-left:16px}',
    '.err{color:var(--crit);padding:20px}',
    '#xx-paused{position:fixed;left:0;right:0;bottom:0;z-index:20;background:#c62828;color:#fff;padding:10px 16px;font-weight:600;font-size:14px}',
    '.nowline{margin:0 0 8px;font-size:14px}.pill.yours{background:var(--good);border-color:var(--good);color:#fff}.mename{background:color-mix(in srgb,var(--accent) 22%,transparent);border-radius:4px;padding:0 3px}',
    '.chips{display:flex;flex-wrap:wrap;gap:5px;margin:0 0 10px}.chip{border:1px solid var(--border);border-radius:999px;padding:1px 9px;font-size:12px}.chip.done{opacity:.5}.chip.current{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent);font-weight:650}',
    '.tile .d2{font-size:12px;color:var(--text-secondary);margin-top:2px}.sm{font-size:13px;color:var(--text-muted);font-weight:400}.tile .v.sm2{font-size:15px;color:var(--text-muted)}',
    // the compact live cards (JNN-API 1.3): no inner scrolling, folded lists, one company per row
    '.lcard .feed{max-height:none;overflow:visible}.lcard details summary{cursor:pointer;color:var(--accent);font-size:13px;padding:6px 0}.lcard p{margin:4px 0;font-size:13px}ul.srh{list-style:none;margin:0;padding:0}ul.srh li{padding:6px 0;border-bottom:1px solid var(--grid);font-size:13px;line-height:1.45}ul.srh li:last-child{border-bottom:0}ul.srh .sw{margin-right:4px}',
    '.feed{list-style:none;margin:0;padding:0;max-height:260px;overflow:auto}.feed li{padding:3px 0 3px 14px;border-bottom:1px solid var(--grid);position:relative;font-size:12.5px}.feed li.head{color:var(--text-muted);font-size:11.5px}',
    '.feed li.new{font-weight:600}.feed li.new:before,.newdot{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--accent)}.feed li.new:before{position:absolute;left:1px;top:8px}',
    'button.lnk{font:inherit;font-size:12px;border:0;background:none;color:var(--accent);cursor:pointer;padding:0;text-decoration:underline}',
    'tr.merow{background:color-mix(in srgb,var(--accent) 12%,transparent)}tr.merow td:first-child{box-shadow:inset 3px 0 0 var(--accent)}',
    '.mesel{font-size:12px}.mesel select{font:inherit;font-size:12px;padding:2px 4px;border:1px solid var(--border);border-radius:6px;background:var(--surface-0);color:var(--text-primary)}',
    '@keyframes fl{0%{background:color-mix(in srgb,var(--accent) 55%,transparent)}100%{background:transparent}}.fl{animation:fl 3s ease-out;border-radius:4px}@media (prefers-reduced-motion:reduce){.fl{animation:none;outline:2px solid var(--accent)}}',
    'h2.sh{display:flex;align-items:center;gap:6px;margin:-4px -6px 6px !important;padding:2px 4px;border-radius:6px}h2.sh .st{flex:1}',
    'h2.sh button{font:inherit;font-size:11px;line-height:1;padding:3px 5px;border:1px solid transparent;border-radius:5px;background:none;color:var(--text-muted);cursor:pointer}h2.sh button:hover{border-color:var(--border);color:var(--text-primary)}',
    'h2.sh .tg{font-size:13px;width:22px}.grip{cursor:grab;color:var(--text-muted);user-select:none;padding:0 2px}.mv{opacity:0;transition:opacity .15s}.card:hover .mv,.card:focus-within .mv{opacity:1}',
    'section.collapsed>*:not(.sh){display:none!important}section.collapsed h2.sh{margin-bottom:-4px!important}section.dragging{opacity:.4}',
    '.cdesc{white-space:normal;max-width:420px;color:var(--text-muted);font-size:11.5px;line-height:1.35;margin-top:2px}',
    '@media (max-width:1100px){.card{padding:10px 12px}th,td{padding:3px 6px}.tile .v{font-size:17px}}',
    '.ticker{display:flex;gap:8px;overflow-x:auto;padding-bottom:2px}.tk{flex:0 0 auto;border:1px solid var(--grid);border-radius:8px;padding:6px 10px;min-width:150px;display:grid;grid-template-columns:auto auto;gap:0 10px;align-items:center}',
    '.tk .nm{font-weight:700}.tk .px{font-size:18px;font-weight:650;font-variant-numeric:tabular-nums}.tk .ch{font-size:12px;font-variant-numeric:tabular-nums}.tk svg{grid-row:1/3;grid-column:2}.tk.closed{opacity:.5}',
    '.up{color:var(--good)}.down{color:var(--crit)}.flat{color:var(--text-muted)}',
    '.tabs{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px}.tabs button{font:inherit;font-size:12px;padding:4px 10px;border-radius:999px;border:1px solid var(--border);background:var(--surface-0);color:var(--text-secondary);cursor:pointer}.tabs button.on{background:var(--accent);border-color:var(--accent);color:#fff}',
    '.dh3{font-size:13px;margin:14px 0 6px;color:var(--text-secondary)}.dma{border:1px solid var(--warn);border-radius:8px;padding:8px 10px;margin:4px 0 8px}' +
      '.pres{color:var(--warn);font-weight:700}.short{color:var(--crit);font-weight:600}.cellv{display:block;font-size:11px;color:var(--text-muted)}',
    '.dsb{width:70px;height:8px;border-radius:4px;background:var(--grid);display:inline-block;overflow:hidden;vertical-align:middle}.dsb i{display:block;height:100%}@media (max-width:620px){.dsb{width:34px}}',
    '.crs{display:flex;flex-wrap:wrap;gap:10px}.crs div{border:1px solid var(--grid);border-radius:10px;padding:6px 12px;min-width:110px}.crs b{font-size:22px;display:block}.crs span{font-size:11.5px;color:var(--text-secondary)}.crd{display:flex;flex-wrap:wrap;gap:3px}.crd span{width:20px;height:20px;border-radius:4px;color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}',
    '.tombs{display:flex;flex-wrap:wrap;gap:10px}.tomb{width:128px;padding:12px 8px 10px;border:1px solid var(--grid);border-radius:60px 60px 6px 6px;background:color-mix(in srgb,var(--text-muted) 10%,var(--surface-1));text-align:center;font-size:12px}.tomb .tt{font-weight:800;letter-spacing:.12em;color:var(--text-muted)}.tomb .tn{font-size:16px;font-weight:700;margin:2px 0}.tomb .tw2,.tomb .tc{color:var(--text-secondary)}.tomb .tl2{margin-top:5px;font-size:11.5px;text-align:left;display:inline-block}',
    '.rcs{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px}.rc{border:1px solid var(--grid);border-radius:10px;padding:8px 10px}.rch{display:flex;align-items:center;gap:4px;margin-bottom:4px;font-size:14px}.grade{margin-left:auto;color:#fff;font-weight:800;border-radius:6px;padding:1px 9px;font-size:16px}.rc td{font-size:12px;padding:2px 4px}.rc td:first-child{color:var(--text-secondary);text-align:left}',
    '.gauges{display:flex;flex-wrap:wrap;gap:10px 18px}.gauge{text-align:center;width:130px}.gl2{font-size:12px;line-height:1.3}.gl2 span{color:var(--text-secondary)}',
    '.hmk{display:grid;grid-template-columns:repeat(var(--cols),minmax(34px,1fr));gap:2px;overflow-x:auto}.hc{border:1px solid var(--grid);border-radius:5px;padding:2px 3px;min-height:34px;font-size:11px;min-width:0;display:flex;flex-direction:column;justify-content:space-between}.hc.empty{border-color:transparent;background:none!important}.hc b{font-size:12px;text-align:right}',
    '.tl text,.fp text{font-size:15px;fill:var(--text-secondary)}.tl .tln{font-weight:650;fill:var(--text-primary)}.tl .tlx,.fp .tlx{font-size:13.5px}.fpg{transition:opacity .2s}.fpb.on,.stb.on,.rsp.on{font-weight:700;text-decoration:none;color:var(--text-primary)}',
    '.mk{display:grid;grid-template-columns:repeat(var(--cols),minmax(34px,1fr));gap:2px;overflow-x:auto}',
    '.mc{border:1px solid var(--grid);border-radius:5px;padding:2px 3px;min-height:40px;font-size:11px;min-width:0}.mc.empty{border-color:transparent}.mp{color:var(--text-secondary);font-variant-numeric:tabular-nums;font-size:10.5px}',
    '.cp{display:block;border-radius:4px;padding:0 3px;margin-top:2px;font-size:10.5px;font-weight:700;text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:default}.cp.mine{outline:2px solid var(--accent);outline-offset:1px}.cp.gh{background:transparent!important;border:1.5px dashed;font-weight:600}',
    '.bankrow{display:flex;flex-wrap:wrap;gap:6px 22px;margin:0 0 10px}.bankrow .bb{flex:1 1 200px;min-width:0}.bankrow .bb:first-child{flex:2 1 260px}.bankrow .bl{margin-top:0}.feed.gl{max-height:420px}.feed li.gl{display:grid;grid-template-columns:92px 1fr;gap:8px;padding-left:0;border-left:4px solid var(--pc,transparent)}.feed li.gl .gu{padding-left:6px;color:var(--text-secondary);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.feed li.gl.me{background:color-mix(in srgb,var(--pc) 14%,transparent)}.feed li.gl.me .gu{color:var(--text);font-weight:700}.feed li.gl.head{border-left-color:transparent}.feed li.mine .gm{font-weight:600;color:var(--accent)}.glr{color:var(--text-muted);font-size:10.5px}.gla{color:var(--text-muted);text-decoration:none;font-size:11px;margin-left:4px;opacity:.55}.gla:hover{opacity:1;color:var(--accent)}.rt td,.rt th{padding:3px 8px;text-align:left;vertical-align:top;white-space:normal}.rt td.n{text-align:right;white-space:nowrap}.rt .stp{color:var(--text-secondary);font-size:11.5px;word-break:break-word}#rt-map svg{width:100%;height:auto;display:block}#rt-map .tabs{margin:0 0 6px}.chart.iso .ser,.chart.iso .enl{opacity:.12}.chart.iso .ser.on,.chart.iso .enl.on{opacity:1}.legend span{cursor:pointer}.legend span.off{opacity:.4}.st-same{color:var(--text-muted)}.rpb{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start}.rpm{flex:1 1 360px;min-width:0}.rps{flex:1 1 280px;min-width:0}.rph{font-size:12px;margin:6px 0 3px;color:var(--text-secondary)}.rpp{display:flex;flex-wrap:wrap;gap:3px 12px;font-size:12px}.rtsel{display:flex;align-items:center;gap:8px;margin:0 0 8px;font-size:12px;color:var(--text-secondary)}.rt tr.tot td{border-top:1px solid var(--border);font-weight:600}.gltools{display:flex;gap:8px;align-items:center;margin:0 0 8px}.gltools input{flex:1;min-width:80px}',
    '.gslide{display:flex;align-items:center;gap:8px;margin:0 0 8px;font-size:12px;color:var(--text-secondary)}.gslide input{flex:1;min-width:80px}',
    '.zl{display:flex;flex-wrap:wrap;gap:4px 12px;margin:8px 0 0;font-size:11.5px;color:var(--text-secondary)}.zl i{display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:5px;vertical-align:-1px;border:1px solid var(--border)}',
    '.dq{display:flex;flex-wrap:wrap;gap:5px;margin:2px 0 10px}.dq .chip{font-variant-numeric:tabular-nums}.dq .chip.next{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent);font-weight:650}.bl{font-size:12px;color:var(--text-muted);margin:6px 0 2px}',
    '.hr1 .tb{margin-left:auto}.mp2{max-height:75vh;overflow-y:auto}.szb{display:inline-flex;gap:2px}.szb .ib.on{background:var(--accent);color:#fff;border-color:var(--accent)}.pn{opacity:.45;background:none;border:0;cursor:pointer;font-size:12px;padding:0 3px;margin-left:auto}.pn:hover,.pn.on{opacity:1}',
    '#dock{margin-top:6px;border-top:1px solid var(--border);padding-top:4px}#dock .dkh{display:flex;gap:10px;align-items:center;font-size:12px;font-weight:700;color:var(--text-secondary)}#dock .dkb{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:8px;max-height:36vh;overflow-y:auto;margin-top:4px}#dock.cl .dkb{display:none}#dock .card{margin:0;box-shadow:none}.lcta{width:100%;box-sizing:border-box;font:11.5px ui-monospace,Menlo,monospace;background:var(--surface-0);color:var(--text-primary);border:1px solid var(--border);border-radius:6px;padding:6px}',
    '.evk{font-size:11.5px}.take{margin:2px 0 8px;font-size:12.5px;color:var(--text-secondary)}.take b{color:var(--text-primary)}.pvt{margin-left:8px;font-size:12px}.pvt .on{font-weight:700;text-decoration:none;color:var(--text-primary)}.cmt{margin-left:8px;font-size:12px}.cmt .cm.on{font-weight:700;text-decoration:none;color:var(--text-primary)}',
    '.rpmv{margin:0 0 4px;font-size:12px;color:var(--text-secondary)}',
    '.badges{display:flex;flex-wrap:wrap;gap:10px}.bdg{display:flex;gap:10px;align-items:center;border:1px solid var(--border);border-radius:10px;padding:8px 12px;min-width:200px;font-size:13px}.bdg .bi{font-size:26px}.bdg .bn{font-weight:650}',
    '.mbars{display:grid;gap:5px}.mb{display:grid;grid-template-columns:92px 1fr auto;gap:2px 10px;align-items:center;font-size:12.5px}.mbt{height:16px}.mbf{display:flex;height:100%;gap:2px;border-radius:0 4px 4px 0;overflow:hidden}.mbf i{display:block;min-width:2px}.mbn{font-weight:600}.mbd{grid-column:2/4;color:var(--text-muted);font-size:11.5px;margin:-2px 0 4px}.pies{display:flex;flex-wrap:wrap;gap:14px 26px}.pie1{display:flex;flex-direction:column;gap:4px;min-width:150px;font-size:12px}.pie1 svg{width:110px;height:110px;flex:none}.pie1 .pl{display:flex;flex-direction:column;gap:2px}.kml{list-style:none;margin:0;padding:0}.kml li{padding:4px 0;border-bottom:1px solid var(--grid);font-size:13px}.kmi{display:inline-block;width:1.5em}',
    '.tg2{margin:0 0 10px}.tg2 .tcs{display:flex;flex-wrap:wrap;gap:4px}.tcp{border:1px solid var(--border);border-radius:6px;padding:1px 7px;font-size:12px;font-variant-numeric:tabular-nums}.tcp.z{opacity:.4;text-decoration:line-through}.tg2.na{opacity:.55}',
    'tr.actrow{background:color-mix(in srgb,var(--good) 14%,transparent)}.act{color:var(--good);font-weight:700}',
    '.tw table th:first-child,.tw table td:first-child{position:sticky;left:0;z-index:1;background:var(--surface-1)}',
    '.tw tr.merow td:first-child{background:color-mix(in srgb,var(--accent) 12%,var(--surface-1))}.tw tr.actrow td:first-child{background:color-mix(in srgb,var(--good) 14%,var(--surface-1))}.tw tr[data-corp].hl td:first-child{background:color-mix(in srgb,var(--accent) 22%,var(--surface-1))}',
    '[data-corp].hl{background-image:linear-gradient(color-mix(in srgb,var(--accent) 22%,transparent),color-mix(in srgb,var(--accent) 22%,transparent));outline:2px solid var(--accent);outline-offset:-2px;animation:hlp 1.1s ease-in-out infinite}@keyframes hlp{50%{outline-color:color-mix(in srgb,var(--accent) 35%,transparent)}}@media (prefers-reduced-motion:reduce){[data-corp].hl{animation:none}}',
    'html.myturn::after{content:"";position:fixed;inset:0;pointer-events:none;box-shadow:inset 0 0 0 5px var(--good);z-index:30;animation:glow 2.4s ease-in-out infinite}@keyframes glow{50%{box-shadow:inset 0 0 0 5px color-mix(in srgb,var(--good) 30%,transparent)}}@media (prefers-reduced-motion:reduce){html.myturn::after{animation:none}}',
    '.glide{position:fixed;left:0;top:0;z-index:40;padding:1px 8px;border-radius:999px;font-weight:700;font-size:12px;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,.3);margin:-10px 0 0 -24px;white-space:nowrap}',
    '.tl{display:flex;flex-wrap:wrap;gap:4px;align-items:center}.tl span.o{border:1px solid var(--border);border-radius:6px;padding:0 6px}.tl small{color:var(--text-muted)}'
  ].join('\n');
  // the narrow-window layout lives in its own style element so it can be switched off
  var NARROW =
    '@media (max-width:720px){main{padding:8px;gap:8px}header{padding:6px 8px}.card{padding:9px 10px}.hr1 h1{font-size:15px}.hr3{flex-wrap:wrap}.rtsel,.gltools,.gslide{flex-wrap:wrap}.tabs{flex-wrap:nowrap;overflow-x:auto}.feed li.gl{grid-template-columns:64px 1fr}.tile{flex-basis:46%}.cdesc{max-width:260px}}';

  // Window size mode: 'half' (wide layout), 'third' (narrow layout), or null = decide from the window width
  function sizePref() {
    var v = lsGet('xxStats.size');
    if (v === 'half' || v === 'third') return v;
    return lsGet('xxStats.wide') === '1' ? 'half' : null;
  }
  // the window size in use: the setting, else "third" for a narrow window and "half" otherwise
  function effSize(w) {
    return sizePref() || ((w.innerWidth || 1000) <= 720 ? 'third' : 'half');
  }
  // settings kept in the browser (localStorage), ignoring browsers that refuse it
  function lsGet(k) {
    try {
      return localStorage.getItem(k);
    } catch (e) {
      return null;
    }
  }
  function lsSet(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch (e) {}
  }
  // Privacy mode: players become Player 1, 2… (seat order of the first game seen), chat is left out
  // and game numbers are hidden, so a screenshot can be shared anywhere. Only this window changes.
  function privacyOn() {
    return lsGet('xxStats.privacy') === '1';
  }
  // the privacy name (Player 1, Player 2, …) for a real player name
  function aliasOf(name) {
    ST.alias = ST.alias || {};
    ST.aliasRev = ST.aliasRev || {};
    if (!ST.alias[name]) {
      var n = Object.keys(ST.alias).length + 1;
      ST.alias[name] = 'Player ' + n;
      ST.aliasRev['Player ' + n] = name;
    }
    return ST.alias[name];
  }
  // a game's JSON with every player name replaced by its privacy name and the chat left out (privacy mode only)
  function anonText(text) {
    if (!privacyOn()) return text;
    try {
      var j = JSON.parse(text),
        names = (j.players || []).map(function (p) {
          aliasOf(p.name);
          return p.name;
        });
      if (j.user && j.user.name && names.indexOf(j.user.name) < 0) {
        names.push(j.user.name);
        ST.alias[j.user.name] = ST.alias[j.user.name] || 'Host';
      }
      if (j.actions)
        j.actions = j.actions.filter(function (a) {
          return a.type !== 'message';
        });
      j.description = '';
      text = JSON.stringify(j);
      names
        .sort(function (a, b) {
          return b.length - a.length;
        })
        .forEach(function (nm) {
          if (!nm) return;
          text = text.replace(
            new RegExp('(^|[^A-Za-z0-9_])' + nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=$|[^A-Za-z0-9_])', 'g'),
            function (all, pre) {
              return pre + ST.alias[nm];
            }
          );
        });
    } catch (e) {}
    return text;
  }
  // fetch a game's JSON from 18xx.games (with the user's own login, as the page does)
  function gameText(id) {
    return fetch('/api/game/' + id, { credentials: 'same-origin' })
      .then(function (r) {
        return r.text();
      })
      .then(anonText);
  }
  // how a game number is shown: the number, or a stable code in privacy mode
  function gidTxt(id) {
    if (!privacyOn()) return '#' + id;
    ST.gidMap = ST.gidMap || {};
    if (!ST.gidMap[id]) ST.gidMap[id] = 'game ' + String.fromCharCode(65 + (Object.keys(ST.gidMap).length % 26));
    return ST.gidMap[id];
  }
  // Two short tones, played in the stats window (the sound toggle click unlocks audio there).
  function beep(w) {
    try {
      var ac = w.__xxAudio;
      if (!ac) return;
      [
        [880, 0],
        [1175, 0.18]
      ].forEach(function (n) {
        var o = ac.createOscillator(),
          gn = ac.createGain(),
          t0 = ac.currentTime + n[1];
        o.type = 'sine';
        o.frequency.value = n[0];
        gn.gain.setValueAtTime(0.0001, t0);
        gn.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
        gn.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
        o.connect(gn);
        gn.connect(ac.destination);
        o.start(t0);
        o.stop(t0 + 0.18);
      });
      ST.beeps = (ST.beeps || 0) + 1;
    } catch (e) {}
  }
  // whether "Follow the round" is on (the window scrolls to the card that matters for the current step)
  function followOn() {
    return lsGet('xxStats.follow') !== '0';
  }
  var KEYS = [
    ['?', 'show or hide this list'],
    ['1 – 9', 'jump to a section'],
    ['H', 'History on / off'],
    ['← →', 'previous / next round in History'],
    ['Esc', 'close, or leave History'],
    ['R', 'refresh now'],
    ['M', 'open the ⋯ menu'],
    ['D', 'dark / light'],
    ['P', 'privacy mode'],
    ['C', 'colour-blind colours'],
    ['F', 'follow the round'],
    ['G', 'glossary'],
    ['L', 'learn this title'],
    ['T', 'back to the top']
  ];
  // show or hide the list of keyboard shortcuts
  function showKeys(w) {
    var doc = w.document,
      old = doc.getElementById('keys');
    if (old) {
      old.remove();
      return;
    }
    var o = doc.createElement('div');
    o.id = 'keys';
    o.innerHTML =
      '<div role="dialog" aria-label="Keyboard shortcuts"><b style="font-size:14px">Keyboard shortcuts</b><table>' +
      KEYS.map(function (k) {
        return '<tr><td><kbd>' + esc(k[0]) + '</kbd></td><td>' + esc(k[1]) + '</td></tr>';
      }).join('') +
      '</table><p class="sub" style="margin:8px 0 0">Keys do nothing while you type in a box. Press Esc or click outside to close.</p></div>';
    o.onclick = function (ev) {
      if (ev.target === o) o.remove();
    };
    doc.body.appendChild(o);
  }
  // the keyboard shortcuts of the window
  function keyHandler(w, d, setPrivacy) {
    var doc = w.document;
    doc.onkeydown = function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      var t = e.target;
      if (t && (/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable)) return;
      var k = e.key,
        click = function (id) {
          var el = doc.getElementById(id);
          if (el) el.click();
        },
        mn = doc.getElementById('mn');
      if (k === '?') {
        showKeys(w);
      } else if (k === 'Escape') {
        var ov =
          doc.getElementById('keys') ||
          doc.getElementById('gloss') ||
          doc.getElementById('learn') ||
          doc.getElementById('xpop');
        if (ov) ov.remove();
        else if (mn && mn.open) {
          mn.open = false;
          ST.menuOpen = false;
        } else if (ST.tt) ttExit();
        else if (ST.ttOpen) {
          ST.ttOpen = false;
          rerender();
        } else return;
      } else if (/^[1-9]$/.test(k)) {
        var jb = doc.querySelectorAll('#jump .jg button')[+k - 1];
        if (jb) jb.click();
        else return;
      } else if (k === 'h' || k === 'H') click('tt');
      else if ((k === 'ArrowLeft' || k === 'ArrowRight') && ST.ttOpen && ST.rounds && ST.rounds.length > 1) {
        var last = ST.rounds.length - 1,
          cur = ST.tt ? ST.tt.idx : last,
          lab = doc.getElementById('tt-l');
        if (lab) lab.textContent = 'loading…';
        ttGo(cur + (k === 'ArrowLeft' ? -1 : 1));
      } else if (k === 'r' || k === 'R') refresh(true);
      else if (k === 'm' || k === 'M') {
        if (mn) {
          mn.open = !mn.open;
          ST.menuOpen = mn.open;
        }
      } else if (k === 'd' || k === 'D') click('th');
      else if (k === 'p' || k === 'P') setPrivacy();
      else if (k === 'c' || k === 'C') click('cbp');
      else if (k === 'f' || k === 'F') click('fol');
      else if (k === 't' || k === 'T') w.scrollTo(0, 0);
      else if (k === 'g' || k === 'G') showGlossary(w, d);
      else if (k === 'l' || k === 'L') showLearn(w, d);
      else return;
      e.preventDefault();
    };
  }
  // the light/dark setting, or null when it follows the default (dark)
  function themePref() {
    var v = lsGet('xxStats.theme');
    return v === 'dark' || v === 'light' ? v : null;
  }
  function isDark(w) {
    var p = themePref();
    return p ? p === 'dark' : true;
  }
  // "I am": the player chosen in the window, else the one recognised from the page's own header (never any login data)
  function myName(names) {
    var v = lsGet('xxStats.me');
    if (v && privacyOn() && ST.alias && ST.alias[v]) v = ST.alias[v];
    if (v !== null) return v && names.indexOf(v) >= 0 ? v : null;
    return ST.autoMe && names.indexOf(ST.autoMe) >= 0 ? ST.autoMe : null;
  }
  // the logged-in user, if they are one of the players (from the page header)
  function detectMe(names) {
    try {
      var nav = document.querySelector('nav, #header, .nav'),
        txt = nav ? nav.textContent : '';
      var hits = names.filter(function (n) {
        var rn = privacyOn() && ST.aliasRev && ST.aliasRev[n] ? ST.aliasRev[n] : n;
        return (
          n &&
          new RegExp('(^|[^A-Za-z0-9_])' + rn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^A-Za-z0-9_])').test(txt)
        );
      });
      return hits.length === 1 ? hits[0] : null;
    } catch (e) {
      return null;
    }
  }
  // compare two version numbers like 0.38.1: negative, 0 or positive
  function cmpVer(a, b) {
    var x = String(a).split('.').map(Number),
      y = String(b).split('.').map(Number);
    for (var i = 0; i < 3; i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
    }
    return 0;
  }
  // look (at most every six hours) whether a newer release is out, for the update button
  function checkLatest() {
    if (ST.latestAt && Date.now() - ST.latestAt < 6 * 3600 * 1000) return;
    ST.latestAt = Date.now();
    try {
      window.__xxLatest = null;
      window.__xxSha = null;
      var sc = document.createElement('script');
      sc.src = 'https://cdn.jsdelivr.net/gh/mvhjim/18xx-jnnstats@main/version.js?t=' + Date.now();
      sc.onload = function () {
        ST.latest = String(window.__xxLatest || '');
        ST.latestSha = /^[0-9a-f]{7,40}$/.test(String(window.__xxSha || '')) ? String(window.__xxSha) : '';
        sc.remove();
        rerender();
      };
      sc.onerror = function () {
        sc.remove();
      };
      document.head.appendChild(sc);
    } catch (e) {}
  }
  // One-click update: load the newest build by its commit hash (a hash is never cached stale, unlike @main). Lasts until the game page is reloaded; the bookmark itself is not changed.
  function updateNow(el) {
    if (!ST.latestSha) return;
    el.textContent = 'updating…';
    var sc = document.createElement('script');
    sc.src = 'https://cdn.jsdelivr.net/gh/mvhjim/18xx-jnnstats@' + ST.latestSha + '/stats.js';
    sc.onload = function () {
      sc.remove();
    };
    sc.onerror = function () {
      sc.remove();
      el.textContent = 'update failed, click the bookmark again';
    };
    document.head.appendChild(sc);
  }
  // the window size and place saved from last time
  function loadBounds() {
    try {
      var b = JSON.parse(lsGet('xxStats.bounds') || 'null');
      if (b && b.w > 300 && b.h > 300) return b;
    } catch (e) {}
    return null;
  }
  // move and resize the window to the saved size and place
  function applyBounds(w, b) {
    try {
      var sc = w.screen || screen,
        al = sc.availLeft || 0,
        at = sc.availTop || 0,
        wd = Math.min(b.w, sc.availWidth),
        ht = Math.min(b.h, sc.availHeight);
      w.resizeTo(wd, ht);
      w.moveTo(
        Math.max(al, Math.min(b.x, al + sc.availWidth - wd)),
        Math.max(at, Math.min(b.y, at + sc.availHeight - ht))
      );
    } catch (e) {}
  }
  // copy text to the clipboard and say on the button whether it worked
  function copyText(w, txt, btn) {
    var done = function (ok) {
      try {
        btn.textContent = ok ? 'copied \u2713' : 'copy failed';
        setTimeout(function () {
          try {
            btn.textContent = 'copy as text';
          } catch (e) {}
        }, 1600);
      } catch (e) {}
    };
    var fallback = function () {
      try {
        var ta = w.document.createElement('textarea');
        ta.value = txt;
        ta.style.cssText = 'position:fixed;left:-9999px';
        w.document.body.appendChild(ta);
        ta.select();
        var ok = w.document.execCommand('copy');
        ta.remove();
        return ok;
      } catch (e) {
        return false;
      }
    };
    try {
      w.navigator.clipboard.writeText(txt).then(
        function () {
          done(true);
        },
        function () {
          done(fallback());
        }
      );
    } catch (e) {
      done(fallback());
    }
  }
  // Standings + value chart as a PNG (drawn on a canvas so it does not depend on the page's styles)
  // badges: optional list of [emoji, title, name, detail, runner-up]; given for finished games (the post-game share card)
  function shareImage(d, ranked, pal, dark, m, me, badges) {
    var th = dark
      ? { bg: '#14181d', tx: '#e8eaed', t2: '#a9b0b8', gr: '#2a3038' }
      : { bg: '#f1f0e7', tx: '#1b1f24', t2: '#5b636c', gr: '#d9d8cc' };
    var W = 900,
      rowH = 28,
      n = ranked.length,
      topH = 64,
      listH = 26 + n * rowH,
      chartTop = topH + listH + 34,
      chartH = 300,
      H = chartTop + chartH + 50,
      S = 2;
    badges = (badges || []).slice(0, 6);
    var bTop = chartTop + chartH + 20,
      bRow = 52;
    if (badges.length) H = bTop + 30 + Math.ceil(badges.length / 2) * bRow + 34;
    var c = document.createElement('canvas');
    c.width = W * S;
    c.height = H * S;
    var x = c.getContext('2d');
    x.scale(S, S);
    var F = function (sz, wt) {
      x.font = (wt || '400') + ' ' + sz + 'px system-ui,-apple-system,Segoe UI,Roboto,sans-serif';
    };
    x.fillStyle = th.bg;
    x.fillRect(0, 0, W, H);
    x.textBaseline = 'alphabetic';
    x.textAlign = 'left';
    F(22, '700');
    x.fillStyle = th.tx;
    x.fillText(d.title + ' \u00b7 ' + d.roundLabel + (d.finished ? ' (final)' : ''), 24, 36);
    F(12.5);
    x.fillStyle = th.t2;
    if (d.finished && ranked.length > 1) {
      F(14, '600');
      x.fillStyle = th.tx;
      x.fillText('🏆 ' + ranked[0].name + ' won by ' + m(ranked[0].value - ranked[1].value), 24, 56);
    } else x.fillText('Player value = cash + shares at market price + private companies', 24, 56);
    var y = topH + 18;
    F(12, '600');
    x.fillStyle = th.t2;
    x.fillText('#', 24, y);
    x.fillText('Player', 52, y);
    x.textAlign = 'right';
    x.fillText('Value', 420, y);
    x.fillText('Cash', 520, y);
    x.textAlign = 'left';
    var maxV = Math.max.apply(
      null,
      ranked
        .map(function (p) {
          return p.value;
        })
        .concat([1])
    );
    ranked.forEach(function (p, i) {
      var yy = topH + 26 + i * rowH + 19,
        col = pal[p.idx % pal.length];
      x.fillStyle = col;
      x.fillRect(52, yy - 12, 12, 12);
      F(15, i === 0 ? '700' : '400');
      x.fillStyle = th.tx;
      x.fillText(String(i + 1), 24, yy);
      x.fillText(p.name + (p.name === me ? ' (me)' : ''), 72, yy);
      x.textAlign = 'right';
      x.fillText(m(p.value), 420, yy);
      F(14);
      x.fillStyle = th.t2;
      x.fillText(m(p.cash), 520, yy);
      x.textAlign = 'left';
      x.fillStyle = col;
      x.globalAlpha = 0.85;
      x.fillRect(560, yy - 13, (316 * p.value) / maxV, 13);
      x.globalAlpha = 1;
    });
    // chart
    var vh = d.valueHistory,
      L = 70,
      R = 110,
      T = chartTop,
      B = chartTop + chartH - 26,
      pw = W - L - R,
      ph = B - T;
    F(14, '700');
    x.fillStyle = th.tx;
    x.fillText('Player value over time', 24, chartTop - 12);
    var all = [];
    vh.series.forEach(function (sr) {
      sr.forEach(function (v) {
        if (v != null) all.push(v);
      });
    });
    var mx = all.length ? Math.max.apply(null, all) : 1,
      mn = Math.min(0, all.length ? Math.min.apply(null, all) : 0),
      st = niceStep((mx - mn) / 4) || 1;
    mx = Math.ceil(mx / st) * st || st;
    mn = Math.floor(mn / st) * st;
    var N = vh.labels.length,
      X = function (i) {
        return L + (N <= 1 ? pw / 2 : (i * pw) / (N - 1));
      },
      Y = function (v) {
        return B - ((v - mn) / (mx - mn || 1)) * ph;
      };
    F(11);
    x.textAlign = 'right';
    for (var gv = mn; gv <= mx + st / 1000; gv += st) {
      x.strokeStyle = th.gr;
      x.lineWidth = 1;
      x.beginPath();
      x.moveTo(L, Y(gv));
      x.lineTo(W - R, Y(gv));
      x.stroke();
      x.fillStyle = th.t2;
      x.fillText(m(gv), L - 8, Y(gv) + 4);
    }
    x.textAlign = 'center';
    var every = Math.max(1, Math.ceil(N / 9));
    for (var li = 0; li < N; li += every) {
      x.fillStyle = th.t2;
      x.fillText(vh.labels[li], X(li), B + 16);
    }
    x.textAlign = 'left';
    var ends = [];
    d.players.forEach(function (p, i) {
      var col = pal[p.idx % pal.length],
        vals = vh.series[i],
        started = false;
      x.strokeStyle = col;
      x.lineWidth = p.name === me ? 3.5 : 2.5;
      x.lineJoin = 'round';
      x.beginPath();
      vals.forEach(function (v, k) {
        if (v == null) return;
        if (!started) {
          x.moveTo(X(k), Y(v));
          started = true;
        } else x.lineTo(X(k), Y(v));
      });
      x.stroke();
      var lastK = -1;
      vals.forEach(function (v, k) {
        if (v != null) lastK = k;
      });
      if (lastK >= 0) {
        x.fillStyle = col;
        x.beginPath();
        x.arc(X(lastK), Y(vals[lastK]), 3.5, 0, 6.3);
        x.fill();
        ends.push({ y: Y(vals[lastK]), name: p.name, col: col });
      }
    });
    ends.sort(function (a, b) {
      return a.y - b.y;
    });
    for (var e = 1; e < ends.length; e++) if (ends[e].y - ends[e - 1].y < 15) ends[e].y = ends[e - 1].y + 15;
    F(12.5, '600');
    ends.forEach(function (o) {
      x.fillStyle = o.col;
      x.fillRect(W - R + 10, o.y - 5, 9, 9);
      x.fillStyle = th.tx;
      x.fillText(o.name, W - R + 24, o.y + 4);
    });
    if (badges.length) {
      F(14, '700');
      x.fillStyle = th.tx;
      x.fillText('Badges', 24, bTop + 8);
      badges.forEach(function (b, i) {
        var bx = 24 + (i % 2) * 430,
          by = bTop + 30 + Math.floor(i / 2) * bRow;
        x.fillStyle = dark ? '#22221f' : '#e7e6dc';
        x.fillRect(bx, by - 4, 412, bRow - 8);
        F(22);
        x.fillText(b[0], bx + 10, by + 28);
        F(13, '700');
        x.fillStyle = th.tx;
        x.fillText(b[1] + ': ' + b[2], bx + 46, by + 16);
        F(11.5);
        x.fillStyle = th.t2;
        var det = String(b[3]);
        if (det.length > 62) det = det.slice(0, 60) + '…';
        x.fillText(det, bx + 46, by + 33);
      });
    }
    F(11);
    x.fillStyle = th.t2;
    x.fillText('18xx-JNNstats by jimiste', 24, H - 14);
    return c;
  }
  // colour helpers: how light a colour is (0 to 1), and a colour mixed towards another
  function luminance(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return 0.5;
    var n = parseInt(m[1], 16);
    var c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }

  function mix(hex, to, amt) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return hex;
    var n = parseInt(m[1], 16),
      tn = parseInt(to.slice(1), 16);
    var c = [16, 8, 0].map(function (sh) {
      var a = (n >> sh) & 255,
        b = (tn >> sh) & 255;
      return Math.round(a + (b - a) * amt);
    });
    return (
      '#' +
      c
        .map(function (v) {
          return ('0' + v.toString(16)).slice(-2);
        })
        .join('')
    );
  }
  // corp colors are the game's own; only near-black ones get lifted on a dark surface so they stay visible
  function displayColor(hex, dark) {
    return dark && luminance(hex) < 0.03 ? mix(hex, '#ffffff', 0.55) : hex;
  }

  // Generic line chart: model = {labels, series:[{name,color,values,kinds?}], fmt}
  // Small pie chart: parts = [{v, c}]
  var TRAIN_COLORS = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#6250d6', '#008300', '#e34948'];
  // the colour used for a train type (by its group), and a small swatch or glyph for it
  function trainColor(d, name) {
    var gs = d.trainGroups || [];
    for (var i = 0; i < gs.length; i++)
      if (gs[i].sym === name || (gs[i].names || []).indexOf(name) >= 0) return TRAIN_COLORS[i % TRAIN_COLORS.length];
    return '#999';
  }
  function trSw(d, name) {
    if (CONFIG[d.title] && CONFIG[d.title].trainClass) {
      var g = trainGlyph(d.title, name);
      if (g) return g;
    }
    return '<i class="sw" style="background:' + trainColor(d, name) + ';border-radius:2px" title="train type"></i>';
  }
  // ---- ECharts (loaded from jsDelivr with a pinned version and an integrity hash; the plain SVG charts remain as the fallback)
  var EC_URL = 'https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js',
    EC_SRI = 'sha384-Mx5lkUEQPM1pOJCwFtUICyX45KNojXbkWdYhkKUKsbv391mavbfoAmONbzkgYPzR';
  // load the chart library once, in the window; the plain SVG charts are used until it is there
  function ensureEcharts(w) {
    if (w.echarts) return Promise.resolve(w.echarts);
    if (w.__ecP) return w.__ecP;
    w.__ecP = new Promise(function (res, rej) {
      var sc = w.document.createElement('script');
      sc.src = EC_URL;
      sc.integrity = EC_SRI;
      sc.crossOrigin = 'anonymous';
      sc.onload = function () {
        res(w.echarts);
      };
      sc.onerror = function () {
        w.__ecP = null;
        rej(new Error('echarts'));
      };
      w.document.head.appendChild(sc);
    });
    return w.__ecP;
  }
  // chart colours for the theme (text, muted text, grid, surface)
  function ecInk(dark) {
    return {
      ink: dark ? '#c3c2b7' : '#52514e',
      mut: '#898781',
      grid: dark ? '#2c2c2a' : '#e1e0d9',
      surf: dark ? '#1a1a19' : '#fcfcfb',
      strong: dark ? '#f0efec' : '#0b0b0b'
    };
  }
  // start a chart in an element, at the given height, and set it to resize with the window
  function ecInit(w, el, h) {
    if (el.closest && el.closest('#dock')) h = Math.min(h, 200);
    el.innerHTML = '';
    el.style.height = h + 'px';
    el.style.position = 'relative';
    var real = null,
      pending = null;
    var make = function () {
      if (real) return real;
      real = w.echarts.init(el, null, { renderer: 'svg', width: el.clientWidth || 600, height: h });
      (w.__ecInst = w.__ecInst || []).push(real);
      if (w.ResizeObserver) {
        var ro = new w.ResizeObserver(function () {
          try {
            real.resize({ width: 'auto', height: h });
          } catch (e) {}
        });
        ro.observe(el);
        real.__ro = ro;
      }
      if (pending) real.setOption(pending);
      return real;
    };
    // charts below the screen are drawn when they come near (the window redraws often); charts above are drawn at once so the page does not jump
    var r = el.getBoundingClientRect(),
      near = !w.IntersectionObserver || (!!el.offsetParent && r.top < (w.innerHeight || 900) + 400);
    if (near) return make();
    var io = new w.IntersectionObserver(
      function (es) {
        if (
          es.some(function (e2) {
            return e2.isIntersecting;
          })
        ) {
          io.disconnect();
          make();
        }
      },
      { rootMargin: '400px' }
    );
    io.observe(el);
    (w.__ecIO = w.__ecIO || []).push(io);
    // backup for browsers that pause the observer: a light check on scroll and when sections are opened
    (w.__ecLazy = w.__ecLazy || []).push({
      el: el,
      make: function () {
        io.disconnect();
        make();
      }
    });
    if (!w.__ecLazyOn) {
      w.__ecLazyOn = 1;
      var check = function () {
        w.__ecLazy = (w.__ecLazy || []).filter(function (x) {
          if (!x.el.isConnected) return false;
          var rr = x.el.getBoundingClientRect();
          if (x.el.offsetParent && rr.top < (w.innerHeight || 900) + 400 && rr.bottom > -400) {
            x.make();
            return false;
          }
          return true;
        });
      };
      var last = 0,
        tmr = null,
        later = function () {
          var now = Date.now();
          if (now - last > 80) {
            last = now;
            check();
          }
          if (!tmr)
            tmr = w.setTimeout(function () {
              tmr = null;
              check();
            }, 150);
        };
      w.addEventListener('scroll', later, { passive: true });
      w.addEventListener('resize', later);
      w.document.addEventListener('click', later);
    }
    return {
      setOption: function (o) {
        if (real) real.setOption(o);
        else pending = o;
      },
      resize: function () {
        if (real) real.resize.apply(real, arguments);
      }
    };
  }
  // free every chart before the window is redrawn
  function ecDisposeAll(w) {
    (w.__ecIO || []).forEach(function (io) {
      try {
        io.disconnect();
      } catch (e) {}
    });
    w.__ecIO = [];
    w.__ecLazy = [];
    (w.__ecInst || []).forEach(function (c) {
      try {
        if (c.__ro) c.__ro.disconnect();
        c.dispose();
      } catch (e) {}
    });
    w.__ecInst = [];
  }
  // the tooltip text for a line chart: each series at the point under the mouse, with the round
  function ecTip(model, extra) {
    return function (params) {
      var ps = (Array.isArray(params) ? params : [params]).filter(function (p) {
        return p.value != null && p.value !== '-' && p.seriesType === 'line';
      });
      if (!ps.length) return '';
      var idx = ps[0].dataIndex;
      ps.sort(function (a, b) {
        return (
          (b.value != null && typeof b.value === 'object' ? b.value.value : b.value) -
          (a.value != null && typeof a.value === 'object' ? a.value.value : a.value)
        );
      });
      return (
        '<div style="font-size:12px"><div style="color:#898781;margin-bottom:3px">' +
        esc(ps[0].axisValueLabel || ps[0].name) +
        '</div>' +
        ps
          .map(function (p) {
            var v =
              typeof p.value === 'object' && p.value !== null && !Array.isArray(p.value) ? p.value.value : p.value;
            return (
              '<div style="display:flex;justify-content:space-between;gap:14px"><span><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:' +
              p.color +
              ';margin-right:5px"></i>' +
              esc(p.seriesName) +
              '</span><b>' +
              esc(model.fmt(v)) +
              '</b></div>'
            );
          })
          .join('') +
        (extra ? extra(idx) : '') +
        '</div>'
      );
    };
  }
  // a line chart (player value, share price, revenue) drawn with the chart library
  function ecLine(w, el, model, o) {
    if (el.closest && el.closest('#dock')) o.height = Math.min(o.height || 300, 200);
    var C = ecInk(o.dark),
      dark = o.dark,
      labels = model.labels,
      ch = ecInit(w, el, o.height || 300);
    var bands = [];
    (o.phases || []).forEach(function (ph, i, arr) {
      var a = labels.indexOf(ph.label);
      if (a < 0 || i % 2) return;
      var nxt = arr
        .slice(i + 1)
        .map(function (x) {
          return labels.indexOf(x.label);
        })
        .filter(function (x) {
          return x > a;
        })[0];
      bands.push([
        {
          name: ph.name,
          xAxis: labels[a],
          itemStyle: { color: dark ? 'rgba(255,255,255,.045)' : 'rgba(11,11,11,.045)' }
        },
        { xAxis: labels[nxt != null ? nxt : labels.length - 1] }
      ]);
    });
    var series = model.series.map(function (s, i) {
      var col = displayColor(s.color, dark),
        data = s.values.map(function (v, k) {
          if (v == null || (o.log && v <= 0)) return null;
          if (s.kinds) {
            var kd = s.kinds[k];
            return {
              value: v,
              itemStyle: {
                color: kd === 'withhold' || kd === 'none' ? C.surf : col,
                borderColor: col,
                borderWidth: 1.6
              }
            };
          }
          return v;
        });
      var so = {
        name: s.name,
        type: 'line',
        data: data,
        color: col,
        symbol: 'circle',
        symbolSize: s.kinds ? 6 : 5,
        showSymbol: !!s.kinds,
        connectNulls: false,
        lineStyle: { width: s.bold ? 3 : 2, type: s.dashed ? 'dashed' : 'solid' },
        emphasis: { focus: 'series', lineStyle: { width: 3 } },
        endLabel: { show: model.series.length <= 12, formatter: '{a}', color: C.ink, fontSize: 11.5, distance: 5 },
        labelLayout: { moveOverlap: 'shiftY' }
      };
      if (i === 0 && bands.length)
        so.markArea = { silent: true, label: { position: 'insideTop', color: C.mut, fontSize: 10.5 }, data: bands };
      var pts = (o.marks || []).filter(function (mk) {
        return mk.series === s.name && s.values[mk.idx] != null;
      });
      if (pts.length)
        so.markPoint = {
          symbol: 'circle',
          symbolSize: 9,
          label: { show: false },
          itemStyle: { color: col, borderColor: C.surf, borderWidth: 2 },
          tooltip: {
            formatter: function (p) {
              return esc(p.name);
            }
          },
          data: pts.map(function (mk) {
            return { name: mk.text, coord: [labels[mk.idx], s.values[mk.idx]] };
          })
        };
      return so;
    });
    var evPts = (o.events || [])
      .filter(function (e) {
        return labels.indexOf(e.label) >= 0;
      })
      .map(function (e) {
        var cl = e.kind === 'close';
        return {
          name: e.text,
          xAxis: e.label,
          y: (o.height || 300) - 30,
          symbol: 'triangle',
          symbolSize: 11,
          itemStyle: { color: cl ? '#e34948' : dark ? '#3987e5' : '#2a78d6', borderColor: C.surf, borderWidth: 1.5 }
        };
      });
    if (evPts.length)
      series.push({
        type: 'line',
        name: '',
        data: [],
        silent: false,
        tooltip: { show: false },
        markPoint: {
          label: { show: false },
          tooltip: {
            show: true,
            trigger: 'item',
            formatter: function (p) {
              return esc(p.name);
            }
          },
          data: evPts
        }
      });
    ch.setOption({
      animationDuration: 450,
      textStyle: { fontFamily: 'inherit' },
      aria: { enabled: true },
      grid: { left: 50, right: model.series.length <= 12 ? 78 : 16, top: 14, bottom: 26 },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: C.mut, type: 'dashed' } },
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        formatter: ecTip(model, o.extra),
        confine: true
      },
      xAxis: {
        type: 'category',
        data: labels,
        boundaryGap: false,
        axisLine: { lineStyle: { color: C.grid } },
        axisTick: { show: false },
        axisLabel: { color: C.mut, fontSize: 11.5, hideOverlap: true }
      },
      yAxis: {
        type: o.log ? 'log' : 'value',
        splitLine: { lineStyle: { color: C.grid } },
        axisLabel: {
          color: C.mut,
          fontSize: 11.5,
          formatter: function (v) {
            return model.fmt(v);
          }
        },
        scale: ST.chartMode === 'pct'
      },
      dataZoom: [{ type: 'inside', zoomOnMouseWheel: 'ctrl', moveOnMouseMove: true, moveOnMouseWheel: false }],
      series: series
    });
    return ch;
  }
  // the company profit-and-loss chart: spending as bars, revenue as a marker
  function ecPL(w, el, rows, o) {
    var C = ecInk(o.dark),
      dark = o.dark,
      ch = ecInit(w, el, Math.max(160, rows.length * 44 + 56)),
      m = o.m;
    var kc = dark ? ['#3987e5', '#199e70', '#c98500', '#9b7be0'] : ['#2a78d6', '#1baf7a', '#eda100', '#7c5cd0'],
      names = rows.map(function (r) {
        return r.corp;
      });
    var kinds = [
      ['Trains', 'trn'],
      ['Tiles', 'tile'],
      ['Tokens', 'tok']
    ];
    if (
      rows.some(function (r) {
        return r.int;
      })
    )
      kinds.push(['Interest', 'int']);
    ch.setOption({
      animationDuration: 450,
      textStyle: { fontFamily: 'inherit' },
      aria: { enabled: true },
      legend: {
        top: 0,
        textStyle: { color: C.ink, fontSize: 12 },
        itemWidth: 10,
        itemHeight: 10,
        data: kinds
          .map(function (k) {
            return k[0];
          })
          .concat(['Revenue'])
      },
      grid: { left: 78, right: 40, top: 30, bottom: 22 },
      tooltip: {
        trigger: 'item',
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        confine: true,
        formatter: function (p) {
          var v = Array.isArray(p.value) ? p.value[0] : p.value;
          return esc(p.name || p.value[1]) + ' · ' + esc(p.seriesName) + ': <b>' + esc(m(v)) + '</b>';
        }
      },
      yAxis: {
        type: 'category',
        data: names,
        inverse: true,
        axisTick: { show: false },
        axisLine: { show: false },
        axisLabel: {
          color: C.ink,
          fontSize: 12,
          formatter: function (v, i) {
            return '{c' + i + '|●}{n|' + v + '}';
          },
          rich: (function () {
            var r = { n: { color: C.ink, fontSize: 12, padding: [0, 0, 0, 5] } };
            names.forEach(function (n, i) {
              r['c' + i] = { color: (o.cols && o.cols[n]) || '#999', fontSize: 12, width: 10, align: 'center' };
            });
            return r;
          })()
        }
      },
      xAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: C.grid } },
        axisLabel: {
          color: C.mut,
          fontSize: 11.5,
          formatter: function (v) {
            return m(v);
          }
        }
      },
      series: kinds
        .map(function (k, i) {
          return {
            name: k[0],
            type: 'bar',
            stack: 's',
            barWidth: 18,
            color: kc[i],
            data: rows.map(function (r) {
              return r[k[1]];
            }),
            itemStyle: { borderColor: C.surf, borderWidth: 2, borderRadius: i === kinds.length - 1 ? [0, 4, 4, 0] : 0 },
            emphasis: { focus: 'series' }
          };
        })
        .concat([
          {
            name: 'Revenue',
            type: 'scatter',
            symbol: 'diamond',
            symbolSize: 13,
            color: dark ? '#d55181' : '#d6336c',
            itemStyle: { borderColor: C.surf, borderWidth: 2 },
            z: 5,
            label: {
              show: true,
              position: 'top',
              distance: 6,
              color: C.ink,
              fontSize: 11,
              fontWeight: 600,
              formatter: function (p) {
                return m(p.value[0]);
              }
            },
            data: rows.map(function (r) {
              return { value: [r.rev, r.corp], name: r.corp };
            })
          }
        ])
    });
    return ch;
  }
  // the cash-flow heat grid: one square per player and round, blue in and orange out
  function ecHeat(w, el, cash, players, o) {
    var C = ecInk(o.dark),
      dark = o.dark,
      m = o.m,
      ch = ecInit(w, el, Math.max(130, players.length * 34 + 60));
    var labs = cash.map(function (c) {
        return c.label;
      }),
      data = [],
      mx = 1;
    players.forEach(function (p, yi) {
      cash.forEach(function (c, xi) {
        var q = c.pp[p.name];
        if (!q) return;
        var net = q.div + q.priv + q.sales - q.buys;
        mx = Math.max(mx, Math.abs(net));
        data.push([xi, yi, net, q]);
      });
    });
    ch.setOption({
      animationDuration: 450,
      textStyle: { fontFamily: 'inherit' },
      aria: { enabled: true },
      grid: { left: 80, right: 14, top: 8, bottom: 40 },
      tooltip: {
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        confine: true,
        formatter: function (p) {
          var q = p.value[3];
          return (
            esc(labs[p.value[0]]) +
            ' · <b>' +
            esc(players[p.value[1]].name) +
            '</b><br>net ' +
            (p.value[2] >= 0 ? '+' : '−') +
            esc(m(Math.abs(p.value[2]))) +
            '<br><span style="color:#898781">dividends ' +
            esc(m(q.div)) +
            ', privates ' +
            esc(m(q.priv)) +
            ', sales ' +
            esc(m(q.sales)) +
            ', bought ' +
            esc(m(q.buys)) +
            '</span>'
          );
        }
      },
      xAxis: {
        type: 'category',
        data: labs,
        splitArea: { show: false },
        axisTick: { show: false },
        axisLine: { show: false },
        axisLabel: { color: C.mut, fontSize: 10.5, hideOverlap: true }
      },
      yAxis: {
        type: 'category',
        data: players.map(function (p) {
          return p.name;
        }),
        inverse: true,
        axisTick: { show: false },
        axisLine: { show: false },
        axisLabel: { color: C.ink, fontSize: 11.5 }
      },
      visualMap: {
        show: false,
        dimension: 2,
        min: -mx,
        max: mx,
        inRange: { color: [dark ? '#d95926' : '#eb6834', dark ? '#383835' : '#f0efec', dark ? '#3987e5' : '#2a78d6'] }
      },
      series: [
        {
          type: 'heatmap',
          data: data,
          itemStyle: { borderColor: C.surf, borderWidth: 2, borderRadius: 3 },
          emphasis: { itemStyle: { borderColor: C.strong } }
        }
      ]
    });
    return ch;
  }

  // Value and price charts can be shown as they are, on a log scale, or as the % change from the first value
  function modeModel(model) {
    if ((ST.chartMode || 'abs') !== 'pct') return model;
    var o = {};
    Object.keys(model).forEach(function (k) {
      o[k] = model[k];
    });
    o.fmt = function (v) {
      return (v >= 0 ? '+' : '−') + Math.abs(Math.round(v)) + '%';
    };
    o.series = model.series.map(function (s) {
      var f = null;
      s.values.some(function (v) {
        if (v != null && v > 0) {
          f = v;
          return true;
        }
        return false;
      });
      var c = {};
      Object.keys(s).forEach(function (k) {
        c[k] = s[k];
      });
      c.values = s.values.map(function (v) {
        return v == null || !f ? null : (v / f - 1) * 100;
      });
      return c;
    });
    return o;
  }
  // the switch above a line chart: normal, log scale or % change
  function modeBar() {
    var md = ST.chartMode || 'abs';
    return (
      '<span class="cmt">' +
      [
        ['abs', 'normal'],
        ['log', 'log scale'],
        ['pct', '% change']
      ]
        .map(function (x) {
          return (
            '<button class="lnk cm' + (md === x[0] ? ' on' : '') + '" data-cm="' + x[0] + '">' + x[1] + '</button>'
          );
        })
        .join(' · ') +
      '</span>'
    );
  }
  // a line chart as plain SVG (used before the chart library loads, and in the replay)
  function lineChart(model, opts) {
    opts = opts || {};
    var W = 640,
      H = opts.height || 269,
      L = 40,
      R = 80,
      T = 8,
      B = 24;
    var pw = W - L - R,
      ph = H - T - B;
    var all = [];
    model.series.forEach(function (s) {
      s.values.forEach(function (v) {
        if (v != null) all.push(v);
      });
    });
    var max = all.length ? Math.max.apply(null, all) : 1,
      min = Math.min(0, all.length ? Math.min.apply(null, all) : 0);
    var rawMin = min,
      step = niceStep((max - min) / 4);
    max = Math.ceil(max / step) * step || step;
    min = Math.floor(min / step) * step;
    if (opts.snap && rawMin < 0 && rawMin > -0.12 * step) min = 0;
    var ticks = [],
      lg = !!opts.log,
      lmin = 1,
      lmax = 10;
    if (lg) {
      var posv = all.filter(function (v) {
        return v > 0;
      });
      lmin = Math.pow(
        10,
        Math.floor(Math.log(Math.max(Math.min.apply(null, posv.length ? posv : [1]), 1e-9)) / Math.LN10 + 1e-9)
      );
      lmax = Math.pow(10, Math.ceil(Math.log(Math.max.apply(null, posv.length ? posv : [10])) / Math.LN10 - 1e-9));
      if (lmax <= lmin) lmax = lmin * 10;
      for (var pw10 = lmin; pw10 <= lmax * 1.0001; pw10 *= 10) {
        ticks.push(pw10);
        if (pw10 * 3 < lmax) ticks.push(pw10 * 3);
      }
    } else for (var tv = min; tv <= max + 1e-9; tv += step) ticks.push(tv);
    var n = model.labels.length;
    var x = function (i) {
      return L + (n <= 1 ? pw / 2 : (i * pw) / (n - 1));
    };
    var y = function (v) {
      if (lg) {
        if (!(v > 0)) return T + ph;
        return T + ph - (Math.log(v / lmin) / Math.log(lmax / lmin)) * ph;
      }
      return T + ph - ((v - min) / (max - min || 1)) * ph;
    };
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(opts.title || '') + '">'];
    ticks.forEach(function (v) {
      out.push(
        '<line x1="' +
          L +
          '" x2="' +
          (L + pw) +
          '" y1="' +
          y(v) +
          '" y2="' +
          y(v) +
          '" stroke="var(--grid)" stroke-width="1"/>'
      );
      out.push(
        '<text x="' +
          (L - 6) +
          '" y="' +
          (y(v) + 4) +
          '" text-anchor="end" font-size="11.5" fill="var(--text-muted)">' +
          esc(model.fmt(v)) +
          '</text>'
      );
    });
    var every = Math.max(1, Math.ceil(n / 12));
    model.labels.forEach(function (lab, i) {
      if ((i % every === 0 && (n - 1 - i >= every || i === n - 1)) || i === n - 1)
        out.push(
          '<text x="' +
            x(i) +
            '" y="' +
            (H - 6) +
            '" text-anchor="middle" font-size="11.5" fill="var(--text-muted)">' +
            esc(lab) +
            '</text>'
        );
    });
    var ends = [];
    model.series.forEach(function (ser, si) {
      var d = '',
        pen = false;
      ser.values.forEach(function (val, i) {
        if (val == null) {
          pen = false;
          return;
        }
        d += (pen ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(val).toFixed(1);
        pen = true;
      });
      var col = displayColor(ser.color, opts.dark);
      var halo = !opts.dark && luminance(col) > 0.6;
      out.push('<g class="ser" data-si="' + si + '">');
      if (halo)
        out.push(
          '<path d="' +
            d +
            '" fill="none" stroke="rgba(0,0,0,.35)" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>'
        );
      out.push(
        '<path data-s="' +
          si +
          '" d="' +
          d +
          '" fill="none" stroke="' +
          col +
          '" stroke-width="' +
          (ser.bold ? 4 : 2) +
          '" stroke-linejoin="round" stroke-linecap="round"' +
          (ser.dashed ? ' stroke-dasharray="5 4"' : '') +
          '/>'
      );
      if (ser.kinds)
        ser.values.forEach(function (val, i) {
          if (val == null) return;
          var k = ser.kinds[i];
          var ring = halo ? 'rgba(0,0,0,.55)' : col;
          if (k === 'half') {
            // ring with a dot: half payout
            out.push(
              '<circle cx="' +
                x(i) +
                '" cy="' +
                y(val) +
                '" r="4" fill="var(--surface-1)" stroke="' +
                ring +
                '" stroke-width="1.6"/><circle cx="' +
                x(i) +
                '" cy="' +
                y(val) +
                '" r="1.8" fill="' +
                ring +
                '"/>'
            );
          } else {
            var hollow = k === 'withhold' || k === 'none';
            out.push(
              '<circle cx="' +
                x(i) +
                '" cy="' +
                y(val) +
                '" r="3.5" fill="' +
                (hollow ? 'var(--surface-1)' : col) +
                '" stroke="' +
                ring +
                '" stroke-width="1.6"/>'
            );
          }
        });
      out.push('</g>');
      for (var li = ser.values.length - 1; li >= 0; li--)
        if (ser.values[li] != null) {
          ends.push({ y: y(ser.values[li]), x: x(li), name: ser.name, color: ser.color, si: si });
          break;
        }
    });
    // direct labels at line ends, de-collided
    if (model.series.length <= 8) {
      ends.sort(function (a, b) {
        return a.y - b.y;
      });
      for (var e = 1; e < ends.length; e++) if (ends[e].y - ends[e - 1].y < 13) ends[e].y = ends[e - 1].y + 13;
      ends.forEach(function (en) {
        out.push(
          '<text class="enl" data-si="' +
            en.si +
            '" x="' +
            (en.x + 7) +
            '" y="' +
            (en.y + 4) +
            '" font-size="11.5" fill="var(--text-secondary)" font-weight="600">' +
            esc(en.name) +
            '</text>'
        );
      });
    }
    out.push(
      '<line class="xh" x1="0" x2="0" y1="' +
        T +
        '" y2="' +
        (T + ph) +
        '" stroke="var(--text-muted)" stroke-dasharray="3 3" visibility="hidden"/>'
    );
    out.push(
      '<rect class="hit" x="' + L + '" y="' + T + '" width="' + pw + '" height="' + ph + '" fill="transparent"/>'
    );
    if (opts.cursor != null && opts.cursor >= 0 && opts.cursor < n) {
      out.push(
        '<line x1="' +
          x(opts.cursor) +
          '" x2="' +
          x(opts.cursor) +
          '" y1="' +
          T +
          '" y2="' +
          (T + ph) +
          '" stroke="var(--accent)" stroke-width="1.5"/>'
      );
      model.series.forEach(function (ser) {
        var vv = ser.values[opts.cursor];
        if (vv != null)
          out.push(
            '<circle cx="' +
              x(opts.cursor) +
              '" cy="' +
              y(vv) +
              '" r="4.5" fill="' +
              displayColor(ser.color, opts.dark) +
              '" stroke="var(--surface-1)" stroke-width="1.5"/>'
          );
      });
    }
    // events on the time axis (drawn last so their tooltips work): phase changes and closures
    var evAt = {};
    (opts.events || []).forEach(function (ev) {
      var ix = model.labels.indexOf(ev.label);
      if (ix >= 0) (evAt[ix] = evAt[ix] || []).push(ev);
    });
    Object.keys(evAt).forEach(function (ix) {
      var xx = x(+ix),
        evs = evAt[ix],
        bad = evs.some(function (e) {
          return e.kind === 'close';
        });
      out.push(
        '<g class="ev"><line x1="' +
          xx +
          '" x2="' +
          xx +
          '" y1="' +
          T +
          '" y2="' +
          (T + ph) +
          '" stroke="' +
          (bad ? 'var(--crit)' : 'var(--accent)') +
          '" stroke-opacity=".28" stroke-dasharray="2 3"/>' +
          '<path d="M' +
          (xx - 5) +
          ' ' +
          (T + ph) +
          'L' +
          (xx + 5) +
          ' ' +
          (T + ph) +
          'L' +
          xx +
          ' ' +
          (T + ph - 9) +
          'Z" fill="' +
          (bad ? 'var(--crit)' : 'var(--accent)') +
          '"><title>' +
          esc(
            evs
              .map(function (e) {
                return e.text;
              })
              .join(' · ')
          ) +
          '</title></path></g>'
      );
    });
    out.push('</svg>');
    return { svg: out.join(''), geom: { W: W, L: L, pw: pw, n: n, x: x } };
  }
  // a tiny line without axes, for the stock ticker
  function sparkline(values, color, dark) {
    var pts = [];
    values.forEach(function (v, i) {
      if (v != null) pts.push([i, v]);
    });
    if (pts.length < 2) return '';
    var W = 96,
      H = 26,
      mn = Math.min.apply(
        null,
        pts.map(function (p) {
          return p[1];
        })
      ),
      mx = Math.max.apply(
        null,
        pts.map(function (p) {
          return p[1];
        })
      );
    var n = values.length - 1 || 1;
    var d = pts
      .map(function (p, i) {
        return (
          (i ? 'L' : 'M') +
          ((p[0] / n) * (W - 4) + 2).toFixed(1) +
          ' ' +
          (H - 3 - ((p[1] - mn) / (mx - mn || 1)) * (H - 6)).toFixed(1)
        );
      })
      .join('');
    var col = displayColor(color, dark);
    return (
      '<svg viewBox="0 0 ' +
      W +
      ' ' +
      H +
      '" width="' +
      W +
      '" height="' +
      H +
      '" aria-hidden="true">' +
      (!dark && luminance(col) > 0.6
        ? '<path d="' + d + '" fill="none" stroke="rgba(0,0,0,.35)" stroke-width="3.5"/>'
        : '') +
      '<path d="' +
      d +
      '" fill="none" stroke="' +
      col +
      '" stroke-width="1.6" stroke-linejoin="round"/></svg>'
    );
  }
  // Stacked area: positives stack up from 0, negatives (short positions) stack down. model: {labels, series:[{name,color,values}], fmt}
  // The widest value range over all players, so every player's portfolio is drawn on the same scale
  function pfExtent(d) {
    var mx = 0,
      mn = 0;
    d.portfolio.forEach(function (pf) {
      var n = pf.labels.length;
      for (var i = 0; i < n; i++) {
        var up = 0,
          dn = 0,
          add = function (v) {
            v = v || 0;
            if (v >= 0) up += v;
            else dn += v;
          };
        add(pf.cash[i]);
        add(pf.priv && pf.priv[i]);
        add(pf.other && pf.other[i]);
        pf.series.forEach(function (sr) {
          add(sr.values[i]);
        });
        if (up > mx) mx = up;
        if (dn < mn) mn = dn;
      }
    });
    return { max: mx, min: mn };
  }
  // a stacked area chart as plain SVG (portfolios)
  function stackedArea(model, opts) {
    opts = opts || {};
    var W = 640,
      H = opts.height || 225,
      L = 40,
      R = 50,
      T = 8,
      B = 24,
      pw = W - L - R,
      ph = H - T - B;
    var n = model.labels.length;
    var up = new Array(n).fill(0),
      down = new Array(n).fill(0);
    var layers = model.series.map(function (ser) {
      var lo = [],
        hi = [];
      ser.values.forEach(function (v, i) {
        v = v || 0;
        if (v >= 0) {
          lo.push(up[i]);
          up[i] += v;
          hi.push(up[i]);
        } else {
          hi.push(down[i]);
          down[i] += v;
          lo.push(down[i]);
        }
      });
      return { ser: ser, lo: lo, hi: hi };
    });
    var max = Math.max.apply(null, up.concat([1, opts.yMax || 0])),
      min = Math.min.apply(null, down.concat([0, opts.yMin || 0]));
    var step = niceStep((max - min) / 4);
    max = Math.ceil(max / step) * step;
    min = Math.floor(min / step) * step;
    var x = function (i) {
      return L + (n <= 1 ? pw / 2 : (i * pw) / (n - 1));
    };
    var y = function (v) {
      return T + ph - ((v - min) / (max - min || 1)) * ph;
    };
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(opts.title || '') + '">'];
    for (var v = min; v <= max + 1e-9; v += step) {
      out.push('<line x1="' + L + '" x2="' + (L + pw) + '" y1="' + y(v) + '" y2="' + y(v) + '" stroke="var(--grid)"/>');
      out.push(
        '<text x="' +
          (L - 6) +
          '" y="' +
          (y(v) + 4) +
          '" text-anchor="end" font-size="11.5" fill="var(--text-muted)">' +
          esc(model.fmt(v)) +
          '</text>'
      );
    }
    var every = Math.max(1, Math.ceil(n / 12));
    model.labels.forEach(function (lab, i) {
      if ((i % every === 0 && (n - 1 - i >= every || i === n - 1)) || i === n - 1)
        out.push(
          '<text x="' +
            x(i) +
            '" y="' +
            (H - 6) +
            '" text-anchor="middle" font-size="11.5" fill="var(--text-muted)">' +
            esc(lab) +
            '</text>'
        );
    });
    layers.forEach(function (ly) {
      var top = ly.hi.map(function (v, i) {
        return x(i).toFixed(1) + ' ' + y(v).toFixed(1);
      });
      var bot = ly.lo
        .map(function (v, i) {
          return x(i).toFixed(1) + ' ' + y(v).toFixed(1);
        })
        .reverse();
      var col = displayColor(ly.ser.color, opts.dark);
      // 2px surface-colored seam between layers
      out.push(
        '<path d="M' +
          top.join('L') +
          'L' +
          bot.join('L') +
          'Z" fill="' +
          col +
          '" fill-opacity="' +
          (ly.ser.muted ? 0.35 : 0.85) +
          '" stroke="var(--surface-1)" stroke-width="1.5" stroke-linejoin="round"/>'
      );
    });
    if (min < 0)
      out.push(
        '<line x1="' + L + '" x2="' + (L + pw) + '" y1="' + y(0) + '" y2="' + y(0) + '" stroke="var(--text-muted)"/>'
      );
    // direct labels for the largest layers at the right edge
    var li = n - 1,
      lab = [];
    layers.forEach(function (ly) {
      var hgt = Math.abs(ly.hi[li] - ly.lo[li]);
      if (hgt > (max - min) * 0.06) lab.push({ y: y((ly.hi[li] + ly.lo[li]) / 2), name: ly.ser.name });
    });
    lab.sort(function (a, b) {
      return a.y - b.y;
    });
    for (var e = 1; e < lab.length; e++) if (lab[e].y - lab[e - 1].y < 13) lab[e].y = lab[e - 1].y + 13;
    lab.forEach(function (lb) {
      out.push(
        '<text x="' +
          (x(li) + 7) +
          '" y="' +
          (lb.y + 4) +
          '" font-size="11.5" font-weight="600" fill="var(--text-secondary)">' +
          esc(lb.name) +
          '</text>'
      );
    });
    out.push(
      '<line class="xh" x1="0" x2="0" y1="' +
        T +
        '" y2="' +
        (T + ph) +
        '" stroke="var(--text-muted)" stroke-dasharray="3 3" visibility="hidden"/>'
    );
    out.push(
      '<rect class="hit" x="' + L + '" y="' + T + '" width="' + pw + '" height="' + ph + '" fill="transparent"/></svg>'
    );
    return { svg: out.join(''), geom: { W: W, L: L, pw: pw, n: n, x: x } };
  }
  // a round step for chart axes (1, 2, 2.5 or 5 times a power of ten)
  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    var p = Math.pow(10, Math.floor(Math.log10(raw))),
      f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  }
  // a clickable legend under a chart; clicking a name hides or shows its line
  function legend(series, dark) {
    return (
      '<div class="legend">' +
      series
        .map(function (s, si) {
          return (
            '<span data-si="' +
            si +
            '" title="Click to show only this one"><i class="sw" style="background:' +
            displayColor(s.color, dark) +
            '"></i>' +
            esc(s.name) +
            '</span>'
          );
        })
        .join('') +
      '</div>'
    );
  }
  // the tooltip and crosshair that follow the mouse over a plain SVG line chart
  function attachHover(doc, el, model, chart, extra, skipZero) {
    var svg = el.querySelector('svg'),
      tip = el.querySelector('.tip'),
      xh = svg.querySelector('.xh'),
      hit = svg.querySelector('.hit');
    function move(ev) {
      var rect = svg.getBoundingClientRect();
      var scale = chart.geom.W / rect.width;
      var px = (ev.clientX - rect.left) * scale;
      var n = chart.geom.n;
      var i = n <= 1 ? 0 : Math.round(((px - chart.geom.L) / chart.geom.pw) * (n - 1));
      i = Math.max(0, Math.min(n - 1, i));
      var xx = chart.geom.x(i);
      xh.setAttribute('x1', xx);
      xh.setAttribute('x2', xx);
      xh.setAttribute('visibility', 'visible');
      var rows = model.series
        .map(function (s) {
          return { s: s, v: s.values[i], k: s.kinds ? s.kinds[i] : null };
        })
        .filter(function (r) {
          return r.v != null && !(skipZero && r.v === 0);
        })
        .sort(function (a, b) {
          return b.v - a.v;
        });
      tip.innerHTML =
        '<div class="t">' +
        esc(model.labels[i]) +
        '</div>' +
        rows
          .map(function (r) {
            return (
              '<div class="r"><span><i class="sw" style="background:' +
              displayColor(r.s.color, isDark(doc.defaultView)) +
              '"></i>' +
              esc(r.s.name) +
              (r.k && r.k !== 'payout' ? ' <small>(' + esc(r.k) + ')</small>' : '') +
              '</span><span>' +
              esc(model.fmt(r.v)) +
              '</span></div>'
            );
          })
          .join('') +
        (extra ? extra(i) : '');
      tip.style.display = 'block';
      var left = xx / scale + 12;
      var tw = tip.offsetWidth;
      if (left + tw > rect.width) left = xx / scale - tw - 12;
      tip.style.left = left + 'px';
      tip.style.top = '6px';
    }
    hit.addEventListener('mousemove', move);
    hit.addEventListener('mouseleave', function () {
      tip.style.display = 'none';
      xh.setAttribute('visibility', 'hidden');
    });
  }

  var ZONES = {
    par: ['#1a7f37', 'par price'],
    close: ['#c62828', 'company closes'],
    endgame: ['#7b1fa2', 'ends the game'],
    unlimited: ['#2a78d6', 'no limit on shares'],
    no_cert_limit: ['#00897b', 'no certificate limit'],
    multiple_buy: ['#8e24aa', 'buy several at once'],
    liquidation: ['#e65100', 'liquidation'],
    acquisition: ['#ef6c00', 'acquisition'],
    convert_range: ['#f9a825', 'conversion range'],
    safe_par: ['#2e7d32', 'safe par'],
    repar: ['#558b2f', 'repar'],
    ignore_one_sale: ['#78909c', 'one sale ignored']
  };
  var ZDESC = {
    par: 'a company can be started (floated) at this price',
    close: 'a company whose price falls here closes',
    endgame: 'the game ends when a company reaches here',
    unlimited: 'no limit on how many shares of it one player may hold',
    no_cert_limit: 'its shares do not count toward the certificate limit',
    multiple_buy: 'you may buy more than one share of it in a turn',
    liquidation: 'the company is liquidated here',
    acquisition: 'the company can be acquired here',
    convert_range: 'the company may convert in this range',
    safe_par: 'a safe price to start a company',
    repar: 'a company that is re-started gets this price',
    ignore_one_sale: 'the first share sold in a round does not move the price'
  };
  var ZFALL = ['#6d4c41', '#00838f', '#ad1457', '#4e342e', '#455a64'];
  // stock market zones: the colour and meaning of a square type, and the text colour that reads on a coloured chip
  function zoneInfo(ty, all) {
    if (ZONES[ty]) return ZONES[ty];
    return [ZFALL[Math.max(0, all.indexOf(ty)) % ZFALL.length], ty.replace(/_/g, ' ')];
  }
  function chipTxt(col) {
    return luminance(col) > 0.45 ? '#111' : '#fff';
  }
  // Body of the stock market section: slider label, the grid itself, and the legend

  // Market square explainer: what a square means and where the price goes from it
  function explainSquare(d, ri, ci) {
    var G = d.grid,
      c = G && G.cells[ri] && G.cells[ri][ci];
    if (!c) return '';
    var m = d.money,
      oneD = G.cells.length === 1,
      parts = ['<b>' + esc(m(c.p)) + '</b>'];
    if (c.t.length)
      parts.push(
        c.t
          .map(function (t) {
            var zi = zoneInfo(t, G.zones);
            return '<b>' + esc(zi[1]) + '</b>' + (ZDESC[t] ? ': ' + esc(ZDESC[t]) : '');
          })
          .join('; ')
      );
    if (c.c.length) parts.push('here now: ' + c.c.map(esc).join(', '));
    var mv = c.mv || {},
      L = oneD
        ? [
            ['right', '→', 'after a good payout'],
            ['left', '←', 'after withholding or a share sale']
          ]
        : [
            ['right', '→', 'after a payout'],
            ['left', '←', 'after withholding'],
            ['down', '↓', 'for each share sold'],
            ['up', '↑', 'when sold out at the end of a stock round']
          ];
    var moves = L.filter(function (x) {
      return mv[x[0]] != null;
    }).map(function (x) {
      return (
        x[1] + ' <b>' + esc(m(mv[x[0]])) + '</b> <span style="color:var(--text-muted)">(usually ' + x[2] + ')</span>'
      );
    });
    var edge = L.filter(function (x) {
      return mv[x[0]] == null && c.mv;
    }).map(function (x) {
      return x[1];
    });
    return (
      parts.join(' · ') +
      (moves.length ? '<br>From here: ' + moves.join(' · ') : '') +
      (edge.length && moves.length ? ' · ' + edge.join(' ') + ' stays put' : '') +
      (moves.length
        ? '<br><span style="color:var(--text-muted)">Moves come from this title\'s rules engine; some titles move more than one step for big payouts.</span>'
        : '')
    );
  }
  // the stock market grid for one round of the slider, with each company on its square and where a payout or withhold would take yours
  function gridBody(d, dark, me, idx, m) {
    var G = d.grid,
      hist = d.gridHist,
      last = hist.length - 1,
      i = Math.min(Math.max(idx, 0), Math.max(last, 0)),
      isNow = i === last;
    var pos = hist.length ? hist[i].pos : {},
      byCell = {},
      pres = {},
      colr = {};
    d.corps.forEach(function (c) {
      pres[c.name] = c.president;
      colr[c.name] = c.color;
    });
    d.ticker.forEach(function (tk) {
      if (!colr[tk.name]) colr[tk.name] = tk.color;
    });
    Object.keys(pos).forEach(function (cn) {
      var k = pos[cn][0] + ',' + pos[cn][1];
      (byCell[k] = byCell[k] || []).push(cn);
    });
    if (isNow)
      G.cells.forEach(function (row, ri) {
        row.forEach(function (c, ci) {
          if (c && c.c.length) byCell[ri + ',' + ci] = c.c.slice();
        });
      });
    var ghosts = {};
    if (isNow && G.ghost) {
      [
        ['pay', '▲', 'pays out'],
        ['hold', '■', 'withholds']
      ].forEach(function (g2) {
        var p2 = G.ghost[g2[0]];
        if (!p2) return;
        (ghosts[p2[0] + ',' + p2[1]] = ghosts[p2[0] + ',' + p2[1]] || []).push({ sym: g2[1], what: g2[2] });
      });
    }
    var oneD = G.cells.length === 1,
      h = [];
    var gcols = G.cols;
    if (oneD) {
      var grows = Math.ceil(G.cols / 16);
      gcols = Math.ceil(G.cols / grows);
    }
    h.push('<div class="mk' + (oneD ? ' one' : '') + '" style="--cols:' + gcols + '">');
    G.cells.forEach(function (row, ri) {
      for (var ci = 0; ci < G.cols; ci++) {
        var c = row[ci];
        if (!c) {
          h.push('<div class="mc empty"></div>');
          continue;
        }
        var zi = c.t.length ? zoneInfo(c.t[0], G.zones) : null,
          here = byCell[ri + ',' + ci] || [];
        var bg = zi
          ? 'color-mix(in srgb,' + zi[0] + ' ' + (dark ? 30 : 22) + '%,var(--surface-1))'
          : 'var(--surface-1)';
        h.push(
          '<div class="mc" data-r="' +
            ri +
            '" data-c="' +
            ci +
            '" style="background:' +
            bg +
            '" title="' +
            esc(
              m(c.p) +
                (c.t.length
                  ? ' · ' +
                    c.t
                      .map(function (x) {
                        return zoneInfo(x, G.zones)[1];
                      })
                      .join(', ')
                  : '') +
                (here.length ? ' · ' + here.join(', ') : '')
            ) +
            '"><div class="mp">' +
            c.p +
            '</div>'
        );
        here.forEach(function (cn) {
          var col = displayColor(colr[cn] || '#9a9a9a', dark);
          h.push(
            '<span class="cp' +
              (me && pres[cn] === me ? ' mine' : '') +
              '" data-corp="' +
              esc(cn) +
              '" style="background:' +
              col +
              ';color:' +
              chipTxt(col) +
              '">' +
              esc(cn) +
              '</span>'
          );
        });
        (ghosts[ri + ',' + ci] || []).forEach(function (gh) {
          var col = displayColor(G.ghost.color || '#9a9a9a', dark);
          h.push(
            '<span class="cp gh" data-corp="' +
              esc(G.ghost.corp) +
              '" style="border-color:' +
              col +
              ';color:' +
              col +
              '" title="' +
              esc(
                G.ghost.corp + ' ' + gh.what + (G.ghost.rev != null ? ' (' + m(G.ghost.rev) + ', its last run)' : '')
              ) +
              '">' +
              gh.sym +
              esc(G.ghost.corp) +
              '</span>'
          );
        });
        h.push('</div>');
      }
    });
    h.push(
      '</div><div class="zl">' +
        G.zones
          .map(function (z) {
            var zi2 = zoneInfo(z, G.zones);
            return (
              '<span><i style="background:color-mix(in srgb,' +
              zi2[0] +
              ' ' +
              (dark ? 30 : 22) +
              '%,var(--surface-1))"></i>' +
              esc(zi2[1]) +
              '</span>'
            );
          })
          .join('') +
        (isNow && G.ghost
          ? '<span><span class="cp gh" style="display:inline;border-color:var(--text-muted);color:var(--text-secondary)">▲ ■</span> where <b>' +
            esc(G.ghost.corp) +
            '</b> goes if it pays out (▲) or withholds (■), if it earns its last revenue again</span>'
          : '') +
        '</div>' +
        '<div class="mkinfo">Hover or tap a square to see what it means and where the price goes from there.</div>'
    );
    return h.join('');
  }
  // Short animated chips that glide from the old holder to the new one when shares or trains change hands
  function glideChip(w, from, to, text, color) {
    try {
      var a = from.getBoundingClientRect(),
        b = to.getBoundingClientRect();
      if (!a.width || !b.width) return;
      var el = w.document.createElement('div');
      el.className = 'glide';
      el.textContent = text;
      el.style.background = color;
      el.style.color = chipTxt(color);
      w.document.body.appendChild(el);
      if (typeof el.animate !== 'function') {
        el.remove();
        return;
      }
      var x0 = a.left + Math.min(a.width, 200) / 2,
        y0 = a.top + a.height / 2,
        x1 = b.left + Math.min(b.width, 200) / 2,
        y1 = b.top + b.height / 2;
      var an = el.animate(
        [
          { transform: 'translate(' + x0 + 'px,' + y0 + 'px)', opacity: 0 },
          { transform: 'translate(' + x0 + 'px,' + y0 + 'px)', opacity: 1, offset: 0.12 },
          { transform: 'translate(' + x1 + 'px,' + y1 + 'px)', opacity: 1, offset: 0.85 },
          { transform: 'translate(' + x1 + 'px,' + y1 + 'px)', opacity: 0 }
        ],
        { duration: 1500, easing: 'ease-in-out' }
      );
      an.onfinish = function () {
        el.remove();
      };
    } catch (e) {}
  }
  // animate what changed since the last redraw (prices, holdings, trains), so a move is easy to spot
  function glideChanges(w, d, dark) {
    var doc = w.document,
      cur = { game: d.id, hold: {}, ipo: {}, pool: {}, trains: {}, depot: {}, pct: {} };
    d.holdings.rows.forEach(function (r2) {
      cur.hold[r2.name] = {};
      Object.keys(r2.cells).forEach(function (cn) {
        cur.hold[r2.name][cn] = r2.cells[cn].pct;
      });
    });
    d.bank2.ipo.forEach(function (x) {
      cur.ipo[x.name] = x.n * x.pct;
      cur.pct[x.name] = x.pct;
    });
    d.bank2.mpool.forEach(function (x) {
      cur.pool[x.name] = x.n * x.pct;
      cur.pct[x.name] = x.pct;
    });
    d.corps.forEach(function (c) {
      cur.trains[c.name] = c.trains.map(function (t) {
        return t.name;
      });
    });
    d.trainGroups.forEach(function (g2) {
      cur.depot[g2.sym] = g2.available;
    });
    var prev = ST.prevMove;
    ST.prevMove = cur;
    var reduced = false;
    try {
      reduced = w.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (e) {}
    if (!prev || prev.game !== d.id || reduced || d.finished) return;
    var colr = {};
    d.corps.forEach(function (c) {
      colr[c.name] = c.color;
    });
    var q = function (sel) {
        return doc.querySelector(sel);
      },
      n = 0;
    var elOf = function (k) {
      return k.indexOf('p:') === 0
        ? q('tr[data-prow="' + k.slice(2) + '"]')
        : q('tr[data-mrow="' + k.slice(2) + '"]') ||
            q('tr[data-crow="' + k.slice(2) + '"]') ||
            q('[data-bank="' + (k.indexOf('i:') === 0 ? 'ipo' : 'pool') + '"]');
    };
    // shares: pair every place that lost a share with one that gained it
    d.corps
      .map(function (c) {
        return c.name;
      })
      .forEach(function (cn) {
        var delta = {};
        Object.keys(cur.hold).forEach(function (pn) {
          var dv = (cur.hold[pn][cn] || 0) - ((prev.hold[pn] || {})[cn] || 0);
          if (dv) delta['p:' + pn] = dv;
        });
        var di = (cur.ipo[cn] || 0) - (prev.ipo[cn] || 0),
          dp = (cur.pool[cn] || 0) - (prev.pool[cn] || 0);
        if (di) delta['i:' + cn] = di;
        if (dp) delta['m:' + cn] = dp;
        var src = Object.keys(delta).filter(function (k) {
            return delta[k] < 0;
          }),
          dst = Object.keys(delta).filter(function (k) {
            return delta[k] > 0;
          });
        src.forEach(function (sk, i) {
          var dk = dst[i] || dst[0];
          if (!dk || n >= 8) return;
          var a3 = elOf(sk),
            b3 = elOf(dk);
          if (a3 && b3) {
            glideChip(w, a3, b3, '+' + Math.abs(delta[sk]) + '% ' + cn, displayColor(colr[cn] || '#9a9a9a', dark));
            n++;
          }
        });
      });
    // trains: from the depot or another company to the buyer; a train that disappears has rusted
    var gone = [],
      got = [];
    Object.keys(cur.trains).forEach(function (cn) {
      var before = (prev.trains[cn] || []).slice();
      cur.trains[cn].forEach(function (nm) {
        var ix = before.indexOf(nm);
        if (ix >= 0) before.splice(ix, 1);
        else got.push({ corp: cn, name: nm });
      });
      before.forEach(function (nm) {
        gone.push({ corp: cn, name: nm });
      });
    });
    got.forEach(function (g3) {
      if (n >= 8) return;
      var gi = gone.findIndex(function (x) {
          return x.name === g3.name;
        }),
        from;
      if (gi >= 0) {
        from = q('tr[data-crow="' + gone[gi].corp + '"]');
        gone.splice(gi, 1);
      } else from = q('[data-bank="depot"]');
      var to = q('tr[data-crow="' + g3.corp + '"]');
      if (from && to) {
        glideChip(w, from, to, g3.name + '-train', '#2a78d6');
        n++;
      }
    });
    gone.forEach(function (g3) {
      if (n >= 8) return;
      var el = q('tr[data-crow="' + g3.corp + '"]');
      if (el) {
        glideChip(w, el, el, g3.name + ' rusted', '#c62828');
        n++;
      }
    });
  }
  // Game log filters: what kind of line, and which company
  var GL_KIND = {
    stock: [/\b(buys|sells|pars|shares?|presidency|short|shorts|certificates?|exchanges)\b/i, /\btrains?\b/i],
    revenue: [/\b(runs|pays out|withholds|receives|earns|collects|share price moves)\b/i],
    track: [/\b(lays|upgrades|token|tile)\b/i],
    trains: [/\b(trains?|phase|rusts?|obsolete)\b/i],
    auction: [/\b(bids?|auction|wins)\b/i]
  };
  var GL_NAMES = { stock: 'Stock', revenue: 'Revenue', track: 'Track', trains: 'Trains', auction: 'Auctions' };
  // whether a game log line passes the filters chosen above the log (kind of line, company)
  function glOk(d, f) {
    var k = ST.glGame === d.id ? ST.glKind : null,
      co = ST.glGame === d.id ? ST.glCo : null;
    if (!k && !co) return true;
    if (f.head) return false;
    if (k) {
      var kk = GL_KIND[k];
      if (!kk[0].test(f.msg) || (kk[1] && kk[1].test(f.msg))) return false;
    }
    if (co) {
      try {
        if (
          !new RegExp('(^|[^A-Za-z0-9])' + co.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Za-z0-9]|$)').test(f.msg)
        )
          return false;
      } catch (e) {
        return false;
      }
    }
    return true;
  }
  // Body of the Game log section: one round's lines, or search hits across the whole log
  function glBody(d, idx, q, col, me) {
    var G = d.gameLog;
    if (!G) return '';
    var prev = null;
    var li = function (f, pre, runs) {
      var who = f.u && !f.head ? f.u : '',
        first = !runs || who !== prev;
      prev = who;
      return (
        '<li class="gl' +
        (f.head ? ' head' : '') +
        (G.meId && f.id === G.meId ? ' mine' : '') +
        (who && who === me ? ' me' : '') +
        '"' +
        (who && col[who] ? ' style="--pc:' + col[who] + '"' : '') +
        '>' +
        '<span class="gu">' +
        (who && first ? esc(who) : '') +
        '</span><span class="gm">' +
        (pre ? '<small class="glr">' + esc(pre) + '</small> ' : '') +
        esc(f.msg) +
        (f.id > 0 && ST.origin
          ? ' <a class="gla" target="_blank" rel="noopener" href="' +
            esc(ST.origin + '/game/' + d.id + '?action=' + f.id) +
            '" title="Open the game on 18xx.games as it stood after this move">↗</a>'
          : '') +
        '</span></li>'
      );
    };
    q = (q || '').trim().toLowerCase();
    if (q) {
      var out = [],
        total = 0;
      G.rounds.forEach(function (r) {
        r.lines.forEach(function (f) {
          if (f.msg.toLowerCase().indexOf(q) >= 0 && glOk(d, f)) {
            total++;
            if (out.length < 300) out.push(li(f, r.label, false));
          }
        });
      });
      return (
        (out.length ? out.join('') : '<li class="head">No lines match.</li>') +
        (total > 300 ? '<li class="head">… and ' + (total - 300) + ' more, narrow the search</li>' : '')
      );
    }
    var rr = G.rounds[Math.min(Math.max(idx, 0), G.rounds.length - 1)];
    var shown = rr.lines.filter(function (f) {
      return glOk(d, f);
    });
    return shown.length
      ? shown
          .map(function (f) {
            return li(f, '', true);
          })
          .join('')
      : '<li class="head">' +
          (shown.length === rr.lines.length
            ? 'Nothing logged in this round.'
            : 'No lines match the filter in this round.') +
          '</li>';
  }
  // 1862 train classes (and any later title that sets trainClass in CONFIG): a coloured glyph before the train name
  function trainGlyph(title, name) {
    var tc = CONFIG[title] && CONFIG[title].trainClass,
      m = tc && /([A-Z])\*?$/.exec(name);
    return m && tc[m[1]] ? '<span title="' + tc[m[1]][1] + '">' + tc[m[1]][0] + '</span> ' : '';
  }
  // Route sketch: the engine's hex grid, laid tiles as colours, one company's routes drawn through the hexes in order
  var RT_PAL = ['#3b82f6', '#f59e0b', '#22c55e', '#ef4444', '#a855f7', '#14b8a6'],
    RT_CLS = { E: '#3b82f6', F: '#f59e0b', L: '#22c55e' };
  var TILE_FILL = {
    white: '#c9c8bc',
    yellow: '#e8d44d',
    green: '#5aa65a',
    brown: '#a47852',
    gray: '#8a8a8a',
    red: '#c0504d',
    blue: '#5b8fc7'
  };
  // Which stops each train of the chosen company (or all companies, '*') visited, as hex ids, with a colour per train (or per company)
  function rtPaths(d, R, corp, pos) {
    var out = [],
      colOf = {};
    d.ticker.forEach(function (t) {
      colOf[t.name] = t.color;
    });
    var runners = R
      ? R.corps.filter(function (c) {
          return corp === '*' ? c.trains.length : c.corp === corp;
        })
      : [];
    runners.forEach(function (C) {
      C.trains.forEach(function (t, i) {
        var ids = t.stops
          .split('-')
          .map(function (x) {
            return {
              id: x
                .replace(/[[\]()]/g, '')
                .split(' + ')[0]
                .trim(),
              skip: /^\[/.test(x)
            };
          })
          .filter(function (x) {
            return pos[x.id];
          });
        var cm = CONFIG[d.title] && CONFIG[d.title].trainClass ? /([A-Z])\*?$/.exec(t.train) : null;
        out.push({
          corp: C.corp,
          t: t,
          ids: ids,
          col:
            corp === '*'
              ? colOf[C.corp] || RT_PAL[out.length % RT_PAL.length]
              : cm && RT_CLS[cm[1]]
                ? RT_CLS[cm[1]]
                : RT_PAL[i % RT_PAL.length]
        });
      });
    });
    return out;
  }
  // where each hex of the board sits in the drawing, for flat and pointy maps
  function hexPos(d, u) {
    var M = d.hexMap,
      flat = M.layout !== 'pointy',
      tx = flat ? 1.5 * u : (Math.sqrt(3) / 2) * u,
      ty = flat ? (Math.sqrt(3) / 2) * u : 1.5 * u;
    var minx = 1e9,
      miny = 1e9,
      maxx = -1e9,
      maxy = -1e9,
      pos = {};
    M.hexes.forEach(function (h) {
      minx = Math.min(minx, h.x);
      miny = Math.min(miny, h.y);
      maxx = Math.max(maxx, h.x);
      maxy = Math.max(maxy, h.y);
    });
    M.hexes.forEach(function (h) {
      pos[h.id] = [tx * (h.x - minx) + u, ty * (h.y - miny) + u];
    });
    return { flat: flat, pos: pos, W: tx * (maxx - minx) + 2 * u, H: ty * (maxy - miny) + 2 * u };
  }
  // The board: tiles as colours (with tile numbers), cities, towns, off-boards, company tokens, and any routes to draw on top.
  // hx = tile/token state of one moment (a replay frame), or null for the board as it is now.
  function heatCounts(d) {
    var G = hexPos(d, 26),
      cnt = {},
      mx = 0;
    d.routes.forEach(function (R) {
      rtPaths(d, R, '*', G.pos).forEach(function (p) {
        var seen = {};
        p.ids.forEach(function (x) {
          if (!x.skip && !seen[x.id]) {
            seen[x.id] = 1;
            cnt[x.id] = (cnt[x.id] || 0) + 1;
            if (cnt[x.id] > mx) mx = cnt[x.id];
          }
        });
      });
    });
    return { cnt: cnt, max: mx };
  }
  // the board as SVG: tiles and their track, cities with stations, off-boards, and optional routes, heat or tints on top
  function boardSvg(d, hx, paths, maxW, heat, tint) {
    var M = d.hexMap,
      u = 26,
      G = hexPos(d, u),
      flat = G.flat,
      pos = G.pos,
      W = G.W,
      H = G.H,
      on = {},
      tokCol = {};
    d.ticker.forEach(function (t) {
      tokCol[t.name] = t.color;
    });
    var o = [
      '<svg viewBox="0 0 ' +
        W.toFixed(0) +
        ' ' +
        H.toFixed(0) +
        '" role="img" aria-label="The board" style="max-width:' +
        Math.round(Math.min(W * 1.5, maxW || 760)) +
        'px">'
    ];
    var poly = function (cx, cy, r) {
      var pts = [];
      for (var a = 0; a < 6; a++) {
        var ang = (flat ? 0 : 30) + a * 60,
          rad = (ang * Math.PI) / 180;
        pts.push((cx + r * Math.cos(rad)).toFixed(1) + ',' + (cy + r * Math.sin(rad)).toFixed(1));
      }
      return pts.join(' ');
    };
    paths.forEach(function (p) {
      p.ids.forEach(function (x) {
        on[x.id] = 1;
      });
    });
    M.hexes.forEach(function (h) {
      var c = pos[h.id],
        lit = on[h.id],
        st = hx && hx[h.id] ? { c: hx[h.id][0], t: hx[h.id][1], k: hx[h.id][2] } : { c: h.c, t: h.t, k: h.k || [] };
      o.push(
        '<polygon points="' +
          poly(c[0], c[1], u - 1) +
          '" fill="' +
          (TILE_FILL[st.c] || TILE_FILL.white) +
          '" fill-opacity="' +
          (st.c === 'white' ? '.22' : '.6') +
          '" stroke="var(--border)" stroke-width="1"><title>' +
          esc(
            h.id +
              (h.loc ? ' ' + h.loc : '') +
              (st.t ? ' · tile ' + st.t : '') +
              ' · ' +
              st.c +
              (st.k.length ? ' · tokens: ' + st.k.join(', ') : '')
          ) +
          '</title></polygon>'
      );
      if (heat && heat.cnt[h.id])
        o.push(
          '<polygon points="' +
            poly(c[0], c[1], u - 1) +
            '" fill="' +
            (heat.col || 'var(--accent)') +
            '" fill-opacity="' +
            (0.15 + (0.7 * heat.cnt[h.id]) / heat.max).toFixed(2) +
            '" stroke="none"><title>' +
            esc(heat.tip ? heat.tip(h.id, heat.cnt[h.id]) : h.id + ': run through ' + heat.cnt[h.id] + ' times') +
            '</title></polygon>'
        );
      if (tint && tint[h.id])
        o.push(
          '<polygon points="' +
            poly(c[0], c[1], u - 1) +
            '" fill="' +
            tint[h.id].c +
            '" fill-opacity=".55" stroke="' +
            tint[h.id].c +
            '" stroke-width="1.5"><title>' +
            esc(tint[h.id].t) +
            '</title></polygon>'
        );
      var cx = c[0].toFixed(1),
        cy = c[1].toFixed(1);
      if (h.city)
        o.push(
          '<circle cx="' +
            cx +
            '" cy="' +
            cy +
            '" r="' +
            (7 + (h.city > 1 ? 2 : 0)) +
            '" fill="var(--surface-1)" stroke="var(--text-muted)" stroke-width="1"/>'
        );
      else if (h.off)
        o.push(
          '<rect x="' +
            (c[0] - 5).toFixed(1) +
            '" y="' +
            (c[1] - 5).toFixed(1) +
            '" width="10" height="10" transform="rotate(45 ' +
            cx +
            ' ' +
            cy +
            ')" fill="var(--surface-1)" stroke="var(--text-muted)" stroke-width="1"/>'
        );
      else if (h.town) o.push('<circle cx="' + cx + '" cy="' + cy + '" r="3" fill="var(--text-muted)"/>');
      st.k.forEach(function (kn, ki) {
        var ang = (ki * 2 * Math.PI) / st.k.length,
          rr = st.k.length > 1 ? 4.2 : 0;
        o.push(
          '<circle cx="' +
            (c[0] + rr * Math.cos(ang)).toFixed(1) +
            '" cy="' +
            (c[1] + rr * Math.sin(ang)).toFixed(1) +
            '" r="3.6" fill="' +
            (tokCol[kn] || '#999') +
            '" stroke="var(--surface-1)" stroke-width="1"><title>' +
            esc(kn) +
            '</title></circle>'
        );
      });
      if (st.t && st.c !== 'white')
        o.push(
          '<text x="' +
            cx +
            '" y="' +
            (c[1] - u * 0.5).toFixed(1) +
            '" text-anchor="middle" font-size="6.5" fill="var(--text-secondary)">#' +
            esc(st.t) +
            '</text>'
        );
      o.push(
        '<text x="' +
          cx +
          '" y="' +
          (c[1] + u * 0.68).toFixed(1) +
          '" text-anchor="middle" font-size="' +
          (lit ? 9 : 7.5) +
          '" fill="var(--text-' +
          (lit ? 'primary' : 'muted') +
          ')"' +
          (lit ? ' font-weight="700"' : '') +
          '>' +
          esc(h.id) +
          '</text>'
      );
    });
    paths.forEach(function (p, i) {
      var off = (i - (paths.length - 1) / 2) * 3.2,
        pts = p.ids.map(function (x) {
          return (pos[x.id][0] + off).toFixed(1) + ',' + (pos[x.id][1] + off).toFixed(1);
        });
      if (pts.length > 1)
        o.push(
          '<polyline points="' +
            pts.join(' ') +
            '" fill="none" stroke="' +
            p.col +
            '" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round" opacity=".9"' +
            (p.dash ? ' stroke-dasharray="7 5"' : '') +
            '/>'
        );
      p.ids.forEach(function (x, k) {
        var e = k === 0 || k === p.ids.length - 1;
        o.push(
          '<circle cx="' +
            (pos[x.id][0] + off).toFixed(1) +
            '" cy="' +
            (pos[x.id][1] + off).toFixed(1) +
            '" r="' +
            (e ? 4.6 : 2.8) +
            '" fill="' +
            (x.skip ? 'var(--surface-1)' : p.col) +
            '" stroke="' +
            p.col +
            '" stroke-width="1.5"/>'
        );
      });
    });
    o.push('</svg>');
    return o.join('');
  }
  // the auto-router's best routes for a run, drawn dashed on the map sketch
  function bestPaths(d, R, corp) {
    var out = [],
      key = ST.rtShow,
      r = key && ST.rtBest && ST.rtBest[key];
    if (!r || !r.paths) return out;
    var act = +key.split('|')[2],
      pos = hexPos(d, 26).pos;
    R.corps.forEach(function (c) {
      if (c.act === act && (corp === '*' || c.corp === corp))
        r.paths.forEach(function (p) {
          out.push({
            corp: c.corp,
            ids: p.ids
              .filter(function (id) {
                return pos[id];
              })
              .map(function (id) {
                return { id: id };
              }),
            col: '#e0a020',
            dash: true
          });
        });
    });
    return out;
  }
  // the map sketch of one operating round's runs (one company or all)
  function rtMapSvg(d, R, corp) {
    return boardSvg(d, null, rtPaths(d, R, corp, hexPos(d, 26).pos).concat(bestPaths(d, R, corp)), 760);
  }
  // the map sketch with its company buttons and explanation
  function rtMapHtml(d, k, corp) {
    var R = d.routes[Math.min(Math.max(k, 0), d.routes.length - 1)],
      runners = R.corps.filter(function (c) {
        return c.trains.length;
      });
    var heat = corp === '#';
    if (!runners.length && !heat) return '<p class="sub">Nobody ran trains in this round.</p>';
    if (
      corp !== '*' &&
      !heat &&
      !runners.some(function (c) {
        return c.corp === corp;
      })
    )
      corp = runners[0].corp;
    var chips = [
      '<button class="pill rtc' + (corp === '*' ? ' cur' : '') + '" data-c="*">All</button>',
      '<button class="pill rtc' +
        (heat ? ' cur' : '') +
        '" data-c="#" title="Which hexes the trains ran through most, over the whole game">Heat</button>'
    ]
      .concat(
        runners.map(function (c) {
          return (
            '<button class="pill rtc' +
            (c.corp === corp ? ' cur' : '') +
            '" data-c="' +
            esc(c.corp) +
            '">' +
            esc(c.corp) +
            '</button>'
          );
        })
      )
      .join(' ');
    if (heat)
      return (
        '<div class="tabs">' +
        chips +
        '</div>' +
        boardSvg(d, null, [], 760, heatCounts(d)) +
        '<p class="sub" style="margin-top:6px">Darker hexes were run through more often, over the whole game (each route counts a hex once). Hover a hex for the number.</p>'
      );
    return (
      '<div class="tabs">' +
      chips +
      ' <button id="rt-ci" class="lnk" title="Copy this map and the routes as a picture, to paste into chat">copy as image</button></div>' +
      rtMapSvg(d, R, corp) +
      '<p class="sub" style="margin-top:6px">Each line joins the stops the engine logs, in order (dashed amber: the auto-router’s best routes, after pressing <i>show on map</i>), so it shows where the train went but not the exact track. One colour per train; a hollow dot is a stop the train skips. Hex colours show the tiles on the board in the game state you are viewing, not necessarily when the route ran. ◯ city &nbsp;◆ off-board &nbsp;• town</p>'
    );
  }
  // One frame of the replay: the board at that moment (with that round's routes), standings and prices
  function rpFrame(d, k, dark, pal, me, sub) {
    var G = hexPos(d, 26),
      R = null,
      lab = d.replay.labels[k],
      mm = /^OR (\d+\.\d+)$/.exec(lab);
    if (mm)
      d.routes.forEach(function (r) {
        if (
          r.label.indexOf('Operating Round ' + mm[1] + ' ') >= 0 ||
          r.label.indexOf('Operating Round ' + mm[1] + ')') >= 0
        )
          R = r;
      });
    var paths = R ? rtPaths(d, R, '*', G.pos) : [],
      hxUse = d.replay.hx[k],
      note = '',
      ev = (d.replay.ev && d.replay.ev[k]) || [];
    if (sub != null && ev.length) {
      var base = d.replay.hx[k - 1] || d.replay.hx[k],
        end = d.replay.hx[k];
      hxUse = {};
      if (base)
        Object.keys(base).forEach(function (id) {
          hxUse[id] = [base[id][0], base[id][1], (base[id][2] || []).slice()];
        });
      for (var j = 0; j <= sub && j < ev.length; j++) {
        var e = ev[j];
        if (e.tile && hxUse[e.tile.hex]) {
          var en = end && end[e.tile.hex];
          hxUse[e.tile.hex] = [
            en && String(en[1]) === e.tile.name ? en[0] : hxUse[e.tile.hex][0],
            e.tile.name,
            hxUse[e.tile.hex][2]
          ];
        }
        if (e.tok && hxUse[e.tok.hex] && hxUse[e.tok.hex][2].indexOf(e.tok.corp) < 0)
          hxUse[e.tok.hex][2].push(e.tok.corp);
      }
      var cur = sub >= 0 ? ev[sub] : null;
      paths = cur && cur.run && R ? rtPaths(d, R, cur.run, G.pos) : [];
      note =
        '<p class="rpmv">' +
        (cur
          ? '<b>Move ' + (sub + 1) + ' of ' + ev.length + ':</b> ' + esc(cur.msg)
          : '<b>Start of ' + esc(lab) + '</b> (' + ev.length + ' moves)') +
        '</p>';
    }
    var rows = d.players
      .map(function (p, i) {
        return { name: p.name, v: d.valueHistory.series[i][k], col: pal[p.idx % pal.length] };
      })
      .filter(function (r) {
        return r.v != null;
      })
      .sort(function (a, b) {
        return b.v - a.v;
      });
    var mx = 0;
    d.valueHistory.series.forEach(function (ser) {
      ser.forEach(function (v) {
        if (v != null && v > mx) mx = v;
      });
    });
    var stand =
      '<table><tbody>' +
      rows
        .map(function (r, i) {
          return (
            '<tr><td>' +
            (i + 1) +
            '</td><td style="text-align:left"><i class="sw" style="background:' +
            r.col +
            '"></i>' +
            (r.name === me ? '<b>' + esc(r.name) + '</b>' : esc(r.name)) +
            '</td><td>' +
            esc(d.money(r.v)) +
            '</td><td style="width:34%"><div class="bar"><i style="width:' +
            Math.max(2, Math.round((100 * r.v) / (mx || 1))) +
            '%;background:' +
            r.col +
            '"></i></div></td></tr>'
          );
        })
        .join('') +
      '</tbody></table>';
    var pk = d.prices.labels.indexOf(lab),
      pr =
        pk < 0
          ? []
          : d.prices.series
              .map(function (sr) {
                return { name: sr.name, v: sr.values[pk], col: sr.color };
              })
              .filter(function (r) {
                return r.v != null;
              })
              .sort(function (a, b) {
                return b.v - a.v;
              });
    var prices = pr.length
      ? '<div class="rpp">' +
        pr
          .map(function (r) {
            return (
              '<span><i class="sw" style="background:' +
              displayColor(r.col, dark) +
              '"></i>' +
              esc(r.name) +
              ' ' +
              esc(d.money(r.v)) +
              '</span>'
            );
          })
          .join('') +
        '</div>'
      : '';
    var vm = {
      labels: d.valueHistory.labels,
      fmt: d.money,
      series: d.players.map(function (p, i) {
        return { name: p.name, color: pal[p.idx % pal.length], values: d.valueHistory.series[i] };
      })
    };
    var ch = lineChart(vm, { title: 'Player value', dark: dark, height: 170, cursor: k });
    return {
      map: note + boardSvg(d, hxUse, paths, 600),
      side:
        '<h3 class="rph">Standings</h3>' +
        stand +
        '<h3 class="rph">Share prices</h3>' +
        prices +
        '<div class="chart" style="margin-top:8px">' +
        ch.svg +
        '</div>',
      routes: paths.length
    };
  }
  // Picture of one company's routes in one round (map + list) for pasting into chat
  function routeImage(d, k, corp, dark) {
    var R = d.routes[k],
      C =
        corp === '*'
          ? { total: '', kind: '' }
          : R.corps.filter(function (c) {
              return c.corp === corp;
            })[0],
      M = d.hexMap;
    var th = dark
      ? { bg: '#14181d', tx: '#e8eaed', t2: '#a9b0b8', gr: '#3a424c' }
      : { bg: '#f1f0e7', tx: '#1b1f24', t2: '#5b636c', gr: '#b9b8ac' };
    var u = 26,
      flat = M.layout !== 'pointy',
      tx = flat ? 1.5 * u : (Math.sqrt(3) / 2) * u,
      ty = flat ? (Math.sqrt(3) / 2) * u : 1.5 * u,
      minx = 1e9,
      miny = 1e9,
      maxx = -1e9,
      maxy = -1e9,
      pos = {};
    M.hexes.forEach(function (h) {
      minx = Math.min(minx, h.x);
      miny = Math.min(miny, h.y);
      maxx = Math.max(maxx, h.x);
      maxy = Math.max(maxy, h.y);
    });
    M.hexes.forEach(function (h) {
      pos[h.id] = [tx * (h.x - minx) + u, ty * (h.y - miny) + u];
    });
    var mw = tx * (maxx - minx) + 2 * u,
      mh = ty * (maxy - miny) + 2 * u,
      sc = 560 / mw,
      S = 2,
      W = 900,
      top = 56,
      H = Math.max(mh * sc, 40 + paths.length * 46 + 60) + top + 16;
    var cv = document.createElement('canvas');
    cv.width = W * S;
    cv.height = H * S;
    var x = cv.getContext('2d');
    x.scale(S, S);
    var F = function (sz, wt) {
      x.font = (wt || '400') + ' ' + sz + 'px system-ui,-apple-system,Segoe UI,Roboto,sans-serif';
    };
    x.fillStyle = th.bg;
    x.fillRect(0, 0, W, H);
    x.textBaseline = 'alphabetic';
    F(17, '700');
    x.fillStyle = th.tx;
    x.fillText(d.title + ' · ' + R.label + ' · ' + (corp === '*' ? 'all companies' : corp), 16, 30);
    F(12);
    x.fillStyle = th.t2;
    x.fillText('Routes as the engine logs them · 18xx-JNNstats', 16, 47);
    var ox = 16,
      oy = top;
    var hexPath = function (cx, cy, r) {
      x.beginPath();
      for (var a = 0; a < 6; a++) {
        var rad = (((flat ? 0 : 30) + a * 60) * Math.PI) / 180,
          px = ox + (cx + r * Math.cos(rad)) * sc,
          py = oy + (cy + r * Math.sin(rad)) * sc;
        if (a) x.lineTo(px, py);
        else x.moveTo(px, py);
      }
      x.closePath();
    };
    var on = {},
      paths = rtPaths(d, R, corp, pos);
    paths.forEach(function (p) {
      p.ids.forEach(function (q) {
        on[q.id] = 1;
      });
    });
    M.hexes.forEach(function (h) {
      var c = pos[h.id];
      hexPath(c[0], c[1], u - 1);
      x.globalAlpha = h.c === 'white' ? 0.22 : 0.65;
      x.fillStyle = TILE_FILL[h.c] || TILE_FILL.white;
      x.fill();
      x.globalAlpha = 1;
      x.strokeStyle = th.gr;
      x.lineWidth = 1;
      x.stroke();
      if (h.city || h.off || h.town) {
        x.beginPath();
        x.arc(ox + c[0] * sc, oy + c[1] * sc, (h.town && !h.city && !h.off ? 3 : 6) * sc, 0, 7);
        x.fillStyle = h.town && !h.city && !h.off ? th.t2 : th.bg;
        x.fill();
        if (!h.town || h.city || h.off) {
          x.strokeStyle = th.t2;
          x.stroke();
        }
      }
      F(on[h.id] ? 10 : 8, on[h.id] ? '700' : '400');
      x.fillStyle = on[h.id] ? th.tx : th.t2;
      x.textAlign = 'center';
      x.fillText(h.id, ox + c[0] * sc, oy + (c[1] + u * 0.66) * sc);
      x.textAlign = 'left';
    });
    paths.forEach(function (p, i) {
      var off = (i - (paths.length - 1) / 2) * 4;
      x.strokeStyle = p.col;
      x.lineWidth = 3.5;
      x.lineJoin = 'round';
      x.lineCap = 'round';
      x.beginPath();
      p.ids.forEach(function (q, j) {
        var px = ox + (pos[q.id][0] + off) * sc,
          py = oy + (pos[q.id][1] + off) * sc;
        if (j) x.lineTo(px, py);
        else x.moveTo(px, py);
      });
      x.stroke();
      p.ids.forEach(function (q, j) {
        var e = j === 0 || j === p.ids.length - 1;
        x.beginPath();
        x.arc(ox + (pos[q.id][0] + off) * sc, oy + (pos[q.id][1] + off) * sc, e ? 5 : 3, 0, 7);
        x.fillStyle = q.skip ? th.bg : p.col;
        x.fill();
        x.strokeStyle = p.col;
        x.lineWidth = 1.5;
        x.stroke();
      });
    });
    var lx = 16 + 560 + 24,
      ly = top + 14;
    paths.forEach(function (p) {
      x.fillStyle = p.col;
      x.beginPath();
      x.arc(lx + 6, ly - 4, 6, 0, 7);
      x.fill();
      F(14, '700');
      x.fillStyle = th.tx;
      x.fillText((corp === '*' ? p.corp + ' ' : '') + p.t.train + '   ' + p.t.rev, lx + 20, ly);
      F(11);
      x.fillStyle = th.t2;
      var words = p.t.stops.split('-'),
        line = '',
        yy = ly + 16;
      words.forEach(function (wd) {
        var t2 = line ? line + '-' + wd : wd;
        if (x.measureText(t2).width > W - lx - 20 - 16) {
          x.fillText(line, lx + 20, yy);
          yy += 14;
          line = wd;
        } else line = t2;
      });
      x.fillText(line, lx + 20, yy);
      ly = yy + 30;
    });
    F(14, '700');
    x.fillStyle = th.tx;
    if (corp !== '*') x.fillText('Total ' + (C.total || '') + (C.kind ? ' · ' + C.kind : ''), lx, ly + 4);
    return cv;
  }
  // Body of the Routes & revenue card: one operating round, a row per train
  // Compare mode: facts about when things happened, as a share of the way through the game
  function cmpFacts(d) {
    var L = d.valueHistory.labels,
      n = Math.max(L.length - 1, 1),
      pct = function (lab) {
        var i = L.indexOf(lab);
        return i < 0 ? null : Math.round((i / n) * 100);
      };
    var f = { phases: [], trains: {}, trainOrder: [] };
    (d.events || []).forEach(function (e) {
      if (e.kind === 'phase')
        f.phases.push({
          name: e.text.replace(/^Phase /, '').replace(/ begins$/, ''),
          label: e.label,
          pct: pct(e.label)
        });
    });
    var an = d.analysis;
    if (an && an.trains)
      an.trains.forEach(function (x) {
        if (f.trains[x.train]) return;
        var lab = String(x.round)
          .replace(/^Operating Round /, 'OR ')
          .replace(/^Stock Round /, 'SR ')
          .replace(/ \(of \d+\)$/, '');
        f.trains[x.train] = { label: lab, pct: pct(lab), price: x.price };
        f.trainOrder.push(x.train);
      });
    f.ors = L.filter(function (l) {
      return /^OR /.test(l);
    }).length;
    f.runRev = 0;
    (d.routes || []).forEach(function (R) {
      R.corps.forEach(function (c) {
        if (c.trains.length && c.totalN != null) f.runRev += c.totalN;
      });
    });
    f.trainSpend =
      an && an.trains
        ? an.trains.reduce(function (a, x) {
            return a + x.price;
          }, 0)
        : 0;
    f.inter =
      an && an.trains
        ? an.trains.filter(function (x) {
            return !x.depot;
          }).length
        : 0;
    f.tileSpend = an
      ? an.track.reduce(function (a, x) {
          return a + x.tileCost;
        }, 0)
      : 0;
    f.tokens = an
      ? an.track.reduce(function (a, x) {
          return a + x.tokens;
        }, 0)
      : 0;
    f.divs =
      an && an.money
        ? an.money.reduce(function (a, x) {
            return a + x.div;
          }, 0)
        : 0;
    f.companies = d.ticker.length;
    return f;
  }
  // load other games to compare with this one (player value as a share of the leader, round by round)
  function loadCompare(w, d, ids) {
    ST.cmp = {
      gid: d.id,
      ids: ids,
      items: [],
      busy: true,
      msg:
        'Loading ' +
        ids.length +
        (ids.length === 1 ? ' game' : ' games') +
        ' and replaying, this takes a few seconds each…'
    };
    rerender();
    var items = [],
      chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () {
        return gameText(id)
          .then(function (text) {
            var raw = JSON.parse(text);
            if (!raw.actions || !raw.actions.length)
              throw new Error('Game ' + id + ' was not found, or has no moves (archived games cannot be replayed).');
            if (raw.title !== d.title)
              throw new Error(
                'Game ' +
                  id +
                  ' is ' +
                  raw.title +
                  ', this game is ' +
                  d.title +
                  '. Only games of the same title can be compared.'
              );
            var p1 = String(d.pin || ''),
              p2 = String((raw.settings && raw.settings.pin) || '');
            if (p1 !== p2)
              throw new Error(
                'Game ' +
                  id +
                  ' uses a different engine version (' +
                  (p2 || 'latest') +
                  ' against ' +
                  (p1 || 'latest') +
                  '), so the numbers are not comparable.'
              );
            return new Promise(function (res) {
              setTimeout(function () {
                res([text, raw]);
              }, 40);
            });
          })
          .then(function (a) {
            var g2 = loadGame(a[0]);
            var d2 = extract(g2, a[1]);
            items.push({ id: id, d2: d2, facts: cmpFacts(d2) });
          });
      });
    });
    return chain
      .then(function () {
        ST.cmp = { gid: d.id, ids: ids, items: items };
        rerender();
      })
      .catch(function (e) {
        ST.cmp = { gid: d.id, ids: ids, items: items, msg: String((e && e.message) || e) };
        rerender();
      });
  }
  // Opal prints a page's data as Opal.hash(...) calls; read the few shapes used (no eval)
  function parseOpal(src) {
    var i = 0,
      n = src.length;
    var ws = function () {
      while (i < n && /\s/.test(src[i])) i++;
    };
    function val() {
      ws();
      var c = src[i];
      if (c === '"') {
        var j = i + 1;
        while (j < n && src[j] !== '"') {
          if (src[j] === '\\') j++;
          j++;
        }
        var str = JSON.parse(src.slice(i, j + 1));
        i = j + 1;
        return str;
      }
      if (c === '[') {
        i++;
        var arr = [];
        ws();
        if (src[i] === ']') {
          i++;
          return arr;
        }
        for (;;) {
          arr.push(val());
          ws();
          if (src[i] === ',') {
            i++;
            continue;
          }
          if (src[i] === ']') {
            i++;
            return arr;
          }
          throw new Error('parse');
        }
      }
      if (src.substr(i, 10) === 'Opal.hash(') {
        i += 10;
        var o = {};
        ws();
        if (src[i] === ')') {
          i++;
          return o;
        }
        for (;;) {
          var k = val();
          ws();
          if (src[i] !== ',') throw new Error('parse');
          i++;
          o[k] = val();
          ws();
          if (src[i] === ',') {
            i++;
            continue;
          }
          if (src[i] === ')') {
            i++;
            return o;
          }
          throw new Error('parse');
        }
      }
      if (src.substr(i, 8) === 'Opal.nil') {
        i += 8;
        return null;
      }
      var mm = /^(true|false|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/.exec(src.slice(i, i + 40));
      if (!mm) throw new Error('parse');
      i += mm[0].length;
      return mm[0] === 'true' ? true : mm[0] === 'false' ? false : parseFloat(mm[0]);
    }
    return val();
  }
  // A player's finished games from their public profile page (scores only, no replay needed)
  function loadProfile(uid) {
    ST.profiles = ST.profiles || {};
    if (ST.profiles[uid]) return Promise.resolve(ST.profiles[uid]);
    return fetch('/profile/' + uid, { credentials: 'same-origin' })
      .then(function (r) {
        return r.text();
      })
      .then(function (html) {
        var a = html.indexOf("Opal.App.$attach('app', "),
          b = html.indexOf('</script>', a);
        if (a < 0 || b < 0) throw new Error('profile page not understood');
        var data = parseOpal(html.slice(a + 23, html.lastIndexOf(')', b)));
        var games = (data.games || [])
          .filter(function (g) {
            return (
              g && g.result && Object.keys(g.result).length && (g.status === 'finished' || g.status === 'archived')
            );
          })
          .map(function (g) {
            return {
              id: g.id,
              title: g.title,
              at: g.finished_at || g.updated_at || 0,
              players: (g.players || []).map(function (p) {
                return { id: p.id, name: p.name };
              }),
              result: g.result
            };
          });
        ST.profiles[uid] = games;
        return games;
      });
  }
  // Route efficiency: replay the game to just before a company's run, let the engine's own auto-router
  // find routes there, and compare. Read only; the game copy is thrown away. One run at a time.
  function bestRun(raw, corp, act) {
    return new Promise(function (resolve, reject) {
      var done = false,
        to = setTimeout(function () {
          if (!done) {
            done = true;
            reject(new Error('timed out'));
          }
        }, 60000);
      setTimeout(function () {
        try {
          var j = {};
          Object.keys(raw).forEach(function (k) {
            j[k] = raw[k];
          });
          j.actions = raw.actions.filter(function (x) {
            return x.id < act;
          });
          j.status = 'active';
          delete j.result;
          var g = Opal.Engine.Game.$load(Opal.JSON.$parse(JSON.stringify(j)));
          var ent = g.$current_entity();
          if (!ent || s(ent.$name()) !== corp) throw new Error('state mismatch');
          var router = Opal.Engine.AutoRouter.$new(g);
          router.$compute(
            ent,
            Opal.hash({
              route_timeout: 6,
              path_timeout: 12,
              callback: function (routes) {
                if (done) return;
                done = true;
                clearTimeout(to);
                try {
                  var paths = [];
                  try {
                    for (var ri = 0; ri < routes.length; ri++) {
                      var hxs = routes[ri].$hexes(),
                        ids = [];
                      for (var qi = 0; qi < hxs.length; qi++) ids.push(s(hxs[qi].$id()));
                      paths.push({ train: s(routes[ri].$train().$name()), ids: ids });
                    }
                  } catch (e0) {
                    paths = [];
                  }
                  resolve({ best: num(g.$routes_revenue(routes)), n: routes.length, paths: paths });
                } catch (e) {
                  reject(e);
                }
              }
            })
          );
        } catch (e) {
          if (!done) {
            done = true;
            clearTimeout(to);
            reject(e);
          }
        }
      }, 30);
    });
  }
  // the best-route results already worked out for this game, kept in the browser
  function loadRtb(d) {
    if (ST.rtbGame === d.id) return;
    ST.rtbGame = d.id;
    ST.rtBest = ST.rtBest || {};
    try {
      var o = JSON.parse(localStorage.getItem('xxStats.rtb.' + d.id) || 'null');
      if (o)
        Object.keys(o).forEach(function (k) {
          if (!ST.rtBest[d.id + '|' + k]) ST.rtBest[d.id + '|' + k] = { s: 'ok', best: o[k].b, paths: o[k].p || [] };
        });
    } catch (e) {}
  }
  // keep the best-route results in the browser, so they need not be worked out again
  function saveRtb(d) {
    try {
      var o = {},
        pre = d.id + '|';
      Object.keys(ST.rtBest || {}).forEach(function (k) {
        var r = ST.rtBest[k];
        if (k.indexOf(pre) === 0 && r.s === 'ok') o[k.slice(pre.length)] = { b: r.best, p: r.paths || [] };
      });
      localStorage.setItem('xxStats.rtb.' + d.id, JSON.stringify(o));
    } catch (e) {}
  }
  // what a company really earned in one run (all its trains)
  function runActual(c) {
    return c.trains.reduce(function (a, x) {
      return a + numIn(x.rev);
    }, 0);
  }
  // how the runs compare with the auto-router's best routes, per player, for Decisions review
  function rtSummary(d) {
    loadRtb(d);
    var o = { tot: 0, n: 0, gap: 0, short: 0 };
    d.routes.forEach(function (R) {
      R.corps.forEach(function (c) {
        if (!c.act || !c.trains.length) return;
        o.tot++;
        var r = ST.rtBest && ST.rtBest[d.id + '|' + c.corp + '|' + c.act];
        if (r && r.s === 'ok') {
          o.n++;
          var a2 = runActual(c);
          if (r.best > a2) {
            o.gap += r.best - a2;
            o.short++;
          }
        }
      });
    });
    return o;
  }
  // the cell next to a run that shows the auto-router's best for it (or the button to work it out)
  function bestCell(d, c) {
    if (!c.act || !d.id) return '';
    var key = d.id + '|' + c.corp + '|' + c.act,
      r = ST.rtBest && ST.rtBest[key];
    if (!r)
      return (
        ' <button class="lnk rt-chk" data-c="' +
        esc(c.corp) +
        '" data-a="' +
        c.act +
        '" title="Replays the game to just before this run and lets the site\'s own auto-router find the best routes it can (about 15 seconds)">check best</button>'
      );
    if (r.s === 'run') return ' <small class="st-same">checking…</small>';
    if (r.s === 'err') return ' <small class="st-same" title="' + esc(r.msg || '') + '">could not check</small>';
    var actual = runActual(c);
    var showB =
      r.best > actual && r.paths && r.paths.length
        ? ' <button class="lnk rt-show" data-k="' + esc(key) + '" data-c="' + esc(c.corp) + '">show on map</button>'
        : '';
    return r.best > actual
      ? showB +
          ' <small class="st-warn" title="The auto-router\'s best routes at that moment. It may not be the true maximum, and it ignores what you might have wanted to leave for other trains.">best found ' +
          r.best +
          ' (+' +
          (r.best - actual) +
          ', ran ' +
          Math.round((actual / r.best) * 100) +
          '%)</small>'
      : ' <small class="st-good">✓ matched the best found (' + r.best + ')</small>';
  }
  // the table of runs for one operating round in Routes & revenue
  function rtBody(d, k, col) {
    var R = d.routes[Math.min(Math.max(k, 0), d.routes.length - 1)],
      rows = '';
    R.corps.forEach(function (c) {
      var sw = col[c.corp] ? '<i class="sw" style="background:' + col[c.corp] + '"></i>' : '';
      if (!c.trains.length) {
        rows +=
          '<tr class="tot"><td>' +
          sw +
          esc(c.corp) +
          '</td><td colspan="3">' +
          esc(c.kind || 'did not run') +
          '</td></tr>';
        return;
      }
      c.trains.forEach(function (t, i) {
        rows +=
          '<tr><td>' +
          (i === 0 ? sw + '<b>' + esc(c.corp) + '</b>' : '') +
          '</td><td>' +
          trainGlyph(d.title, t.train) +
          esc(t.train) +
          '</td><td class="n">' +
          esc(t.rev) +
          '</td><td class="stp">' +
          esc(t.stops) +
          (learnLevel()
            ? ' <button class="lnk rwhy" data-s="' +
              esc(t.stops) +
              '" data-r="' +
              esc(t.rev) +
              '" data-t="' +
              esc(c.corp + ' ' + t.train) +
              '">why?</button>'
            : '') +
          (t.same
            ? ' <small class="st-same" title="The same train ran the same stops as in this company\'s previous run">= same</small>'
            : '') +
          '</td></tr>';
      });
      rows +=
        '<tr class="tot"><td></td><td>total' +
        (c.extra.length ? ' (+ ' + esc(c.extra.join(', ')) + ' extra)' : '') +
        '</td><td class="n">' +
        esc(c.total || '') +
        (c.delta
          ? ' <small class="' +
            (c.delta < 0 ? 'st-warn' : 'st-good') +
            '" title="Compared with this company\'s previous run">' +
            (c.delta < 0 ? '▼ ' : '▲ ') +
            esc(String(Math.abs(c.delta))) +
            '</small>'
          : '') +
        '</td><td>' +
        esc(c.kind || '') +
        bestCell(d, c) +
        '</td></tr>';
    });
    var anyChk = R.corps.some(function (c) {
      return c.act && c.trains.length && !(ST.rtBest && ST.rtBest[d.id + '|' + c.corp + '|' + c.act]);
    });
    var SM = rtSummary(d),
      ra = ST.rtAll && ST.rtAll.gid === d.id && ST.rtAll.running ? ST.rtAll : null;
    var gameBar = ra
      ? '<p class="sub" style="margin:0 0 6px">Checking the whole game: ' +
        SM.n +
        ' of ' +
        SM.tot +
        ' runs <button class="lnk rt-stop">stop</button></p>'
      : SM.tot > SM.n
        ? '<p class="sub" style="margin:0 0 6px"><button class="lnk rt-game">check the whole game</button> <small style="color:var(--text-muted)">' +
          (SM.tot - SM.n) +
          ' runs left to check, roughly ' +
          Math.ceil(((SM.tot - SM.n) * 15) / 60) +
          ' minutes; you can stop at any time</small></p>'
        : '';
    var sumBar = SM.n
      ? '<p class="sub" style="margin:0 0 6px"><b>' +
        SM.n +
        ' of ' +
        SM.tot +
        ' runs checked:</b> ' +
        (SM.short
          ? SM.short + ' left money on the table, <span class="st-warn">' + esc(d.money(SM.gap)) + ' in total</span>'
          : '<span class="st-good">all matched the best found</span>') +
        '</p>'
      : '';
    return (
      gameBar +
      sumBar +
      (anyChk
        ? '<p class="sub" style="margin:0 0 6px"><button class="lnk rt-all">check every company in this round</button> <small style="color:var(--text-muted)">replays to just before each run and asks the site\'s own auto-router for the best routes it can find; about 15 seconds each</small></p>'
        : '') +
      '<table class="rt"><thead><tr><th>Company</th><th>Train</th><th>Revenue</th><th>Stops (as the engine logs them)</th></tr></thead><tbody>' +
      rows +
      '</tbody></table>'
    );
  }

  // ---------- Learning mode: glossary, ⓘ explanations, round banner, explanation level ------------------
  // Level: '' (off), 'beginner' (everything) or 'intermediate' (only the less obvious terms).
  function learnLevel() {
    var v = lsGet('xxStats.learn');
    return v === 'beginner' || v === 'intermediate' ? v : '';
  }
  // the glossary terms marked "I know this" (their ⓘ marks are hidden)
  function knownSet() {
    try {
      return JSON.parse(lsGet('xxStats.known') || '[]');
    } catch (e) {
      return [];
    }
  }
  function setKnown(k, on) {
    var a = knownSet().filter(function (x) {
      return x !== k;
    });
    if (on) a.push(k);
    lsSet('xxStats.known', JSON.stringify(a));
  }
  // Each term: title, basic (hidden at the intermediate level), and a text that may use this game's own numbers.
  function glossary(d) {
    var p0 = d.players[0] || {},
      oneD = d.grid && d.grid.cells.length === 1;
    var cur = (d.phases || []).filter(function (p) {
      return p.status === 'current';
    })[0];
    var rustTxt = (d.trainGroups || [])
      .filter(function (g) {
        return g.rustsOn;
      })
      .map(function (g) {
        return 'the ' + g.sym + ' rusts when the first ' + g.rustsOn + ' is bought';
      });
    var obsTxt = (d.trainGroups || [])
      .filter(function (g) {
        return g.obsoleteOn;
      })
      .map(function (g) {
        return 'the ' + g.sym + ' becomes obsolete at the first ' + g.obsoleteOn;
      });
    var T = d.title;
    return {
      'stock-round': {
        t: 'Stock round',
        basic: true,
        x: 'Players take turns buying or selling shares and starting companies. In most titles you may buy one certificate per turn and sell as many as you like. The round ends when everyone passes in a row.'
      },
      'operating-round': {
        t: 'Operating round',
        basic: true,
        x:
          'Each company in turn (highest share price first in most titles) lays track, places a station, runs its trains for revenue, pays out or withholds, and may buy trains. The president decides for the company.' +
          (cur && cur.ors
            ? ' In ' + T + ' right now there are ' + cur.ors + ' operating rounds after each stock round.'
            : '')
      },
      'set': {
        t: 'Set of operating rounds',
        basic: false,
        x:
          'The operating rounds between two stock rounds. How many there are depends on the phase.' +
          (cur && cur.ors ? ' Now: ' + cur.ors + '.' : '')
      },
      'phase': {
        t: 'Phase',
        basic: true,
        x:
          'The stage of the game, moved on by buying the first train of a new type. A new phase can allow new tile colours, change the train limit and the number of operating rounds, and close private companies.' +
          (cur
            ? ' Now: phase ' +
              cur.name +
              (cur.trainLimit ? ', train limit ' + cur.trainLimit : '') +
              (cur.ors ? ', ' + cur.ors + ' ORs per set' : '') +
              '.'
            : '')
      },
      'par': {
        t: 'Par price',
        basic: true,
        x: "The price a company starts at. The player who starts it chooses the par price from the allowed squares and buys the president's certificate at that price."
      },
      'float': {
        t: 'Float',
        basic: true,
        x: 'A company floats, and gets its money and its first turn, once enough of its shares are sold. How many depends on the title (often 50% or 60%).'
      },
      'president': {
        t: 'President',
        basic: true,
        x: "The player with the most shares of a company. They hold the president's certificate (usually 20%) and make all of the company's decisions. If someone else gets more shares, the presidency passes to them."
      },
      'certificate': {
        t: 'Certificate',
        basic: true,
        x: "A share certificate (usually 10%) or a president's certificate (usually 20%). Private companies are certificates too."
      },
      'cert-limit': {
        t: 'Certificate limit',
        basic: false,
        x:
          'The most certificates one player may hold.' +
          (p0.certLimit ? ' In this game: ' + p0.certLimit + '.' : '') +
          ' Shares in some market zones may not count. Over the limit you must sell down.'
      },
      'ipo': {
        t: 'Initial offering (IPO)',
        basic: false,
        x:
          "The company's own unsold shares. Depending on the title, the company gets the money as each of these shares is bought (incremental capitalization) or all at once when it floats (full capitalization)" +
          (T === '1846' ? '; 1846 is incremental: the company gets the money for every share bought from it' : '') +
          '.'
      },
      'pool': {
        t: 'Bank pool (market)',
        basic: false,
        x: 'Shares sold by players go here and can be bought back at the current price; that money goes to the bank, not the company. The pool can usually hold at most 50% of a company.'
      },
      'payout': {
        t: 'Pay out',
        basic: true,
        x:
          'The company gives its run revenue to the shareholders, per share. The share price usually moves up' +
          (oneD ? ' (right on this single-row market)' : ' (right on the market)') +
          '.'
      },
      'withhold': {
        t: 'Withhold',
        basic: true,
        x:
          'The company keeps its revenue in its treasury, often to save for a train. The share price usually drops' +
          (oneD ? ' (left)' : ' (left on the market)') +
          '.'
      },
      'half': {
        t: 'Half pay',
        basic: false,
        x: 'Some titles let a company pay half its revenue to shareholders and keep the other half.'
      },
      'train': {
        t: 'Train',
        basic: true,
        x: "A company needs at least one train to run. A train's number is how many stops it may visit. Trains are bought from the bank in a fixed order; each new type can start a phase."
      },
      'rust': {
        t: 'Rust',
        basic: true,
        x:
          'When the first train of a certain type is bought, older trains are removed from the game at once.' +
          (rustTxt.length ? ' In ' + T + ': ' + rustTxt.join('; ') + '.' : '')
      },
      'obsolete': {
        t: 'Obsolete',
        basic: false,
        x:
          'An obsolete train is on its way out: it can usually run one more time and is then removed. Not every title uses this.' +
          (obsTxt.length ? ' In ' + T + ': ' + obsTxt.join('; ') + '.' : '')
      },
      'train-limit': {
        t: 'Train limit',
        basic: false,
        x:
          'How many trains one company may own. It usually falls in later phases; extra trains go to the bank pool.' +
          (d.trainLimit ? ' Now: ' + d.trainLimit + '.' : '')
      },
      'trainless': d.noEbuy
        ? {
            t: 'A company without trains',
            basic: false,
            x:
              'In this title a president never pays for a train. A company without one earns nothing' +
              (d.deal && d.deal.zones ? ', and if it ends its turn without one it is liquidated' : '') +
              '.'
          }
        : {
            t: 'Emergency train buy',
            basic: false,
            x: 'A company that must own a train but has none, and cannot afford one, gets help from its president, who pays the rest from their own cash. If that is not enough, they may have to sell shares, and in the worst case go bankrupt.'
          },
      'token': {
        t: 'Station (token)',
        basic: true,
        x: "A company's marker in a city. Routes must start from one of its own stations, and a city full of other companies' stations blocks routes through it."
      },
      'route': {
        t: 'Route and revenue',
        basic: true,
        x: "Each train runs a route along connected track, visiting up to its number of stops. Revenue is the sum of the stops' values; one train may not reuse track another of the same company's trains uses."
      },
      'tile': {
        t: 'Tile lay and upgrade',
        basic: true,
        x: 'Each operating turn a company may lay a yellow tile or upgrade one (yellow → green → brown → grey) when the phase allows that colour. Upgrades usually raise city values.'
      },
      'offboard': {
        t: 'Off-board area',
        basic: false,
        x: 'The red areas at the map edge. They are worth more in later phases and are usually route ends.'
      },
      'private': {
        t: 'Private company',
        basic: true,
        x: 'A small company owned by one player, paying a fixed income each operating round. Many have a special ability. They usually close in a later phase or when a company buys them.'
      },
      'minor': {
        t: 'Minor company',
        basic: false,
        x: 'A small company with one owner that runs trains and earns, and often merges into a major company later.'
      },
      'priority': {
        t: 'Priority deal',
        basic: true,
        x: 'Who acts first in the next stock round. In most titles it goes to the player after the last one to act.'
      },
      'bank': {
        t: 'Bank and bank break',
        basic: false,
        x:
          'The bank pays all revenue and salaries. When it runs out of money the game ends, usually after the current set of operating rounds.' +
          (d.info && d.info.ends && d.info.ends.length
            ? ' In this game the end comes when: ' + d.info.ends.join('; ') + '.'
            : '')
      },
      'dump': {
        t: 'Dumping a company',
        basic: false,
        x: 'A president can sell enough shares that another player holds more, and the company (with its debts and missing trains) passes to them. Watch out for this when you hold 20% or more of a company in trouble.'
      },
      'player-value': {
        t: 'Player value',
        basic: true,
        x: 'Cash plus your shares at market price plus private companies. The highest player value at the end wins.'
      },
      'market': {
        t: 'Stock market',
        basic: true,
        x: oneD
          ? 'This title has a single-row market: a payout moves the price right, a withhold or a share sale moves it left.'
          : 'Payout moves the price right, withholding moves it left, each share sold moves it down, and a company sold out at the end of a stock round moves up. Some squares have special meanings (colours).'
      },
      'short': {
        t: 'Short selling',
        basic: false,
        x: 'Selling a share you do not own, to buy it back later at a lower price. Only some titles allow it (the 1817 family): a short pays the dividend instead of receiving it, and must be closed eventually.'
      },
      'ma-zone': {
        t: 'Acquisition and liquidation zones',
        basic: false,
        x: 'The squares at the far left of the stock market in the 1817 family. A company whose price falls into the acquisition zone is offered to the other companies in the next Acquisition round; one in the liquidation zone is auctioned by the bank, and its president pays any loans its cash and the winning bid do not cover. Loans taken, withheld dividends and unsold shares push a price left.'
      },
      'liquidation': {
        t: 'Liquidation',
        basic: false,
        x: 'A company that is liquidated stops operating and is auctioned to the other companies. In the 1817 family this happens when its price reaches the liquidation zone, when it ends its turn without a train, or when it cannot pay its interest.'
      },
      'loan': {
        t: 'Loans',
        basic: false,
        x: 'In some titles (the 1817 family, for example) a company can take loans from the bank, paying interest each operating round; too many loans can force a company to liquidate.'
      }
    };
  }
  // Labels on screen that get an ⓘ, matched as whole words, in order of preference
  var XI_MAP = [
    [/^stock round helper$/i, 'stock-round'],
    [/^round$/i, 'operating-round'],
    [/^phase$/i, 'phase'],
    [/^bank( cash)?$/i, 'bank'],
    [/^certs?$/i, 'cert-limit'],
    [/^president( now)?$/i, 'president'],
    [/^ipo$/i, 'ipo'],
    [/^market$/i, 'pool'],
    [/^shares in the market/i, 'pool'],
    [/^shares in the initial offering/i, 'ipo'],
    [/^rusts when$/i, 'rust'],
    [/^obsolete when$/i, 'obsolete'],
    [/^train limit/i, 'train-limit'],
    [/^next rust$/i, 'rust'],
    [/^next train$/i, 'train'],
    [/^next phase$/i, 'phase'],
    [/^value$/i, 'player-value'],
    [/^stock market$/i, 'market'],
    [/^tokens left$/i, 'token'],
    [/^routes & revenue$/i, 'route'],
    [/^minors & private companies$/i, 'private'],
    [/^priority deal tracker$/i, 'priority'],
    [/^withholding vs paying out$|^payout or withhold$/i, 'withhold'],
    [/^train status$/i, 'trainless'],
    [/^tile manifest$/i, 'tile'],
    [/^trains, phases & bank$/i, 'train'],
    [/^to the m&a zone$/i, 'ma-zone'],
    [/^loans$/i, 'loan'],
    [/^short positions$/i, 'short'],
    [/^if liquidated/i, 'liquidation']
  ];
  // put an ⓘ next to every word in the window that has a glossary entry (Learning mode)
  function addXi(w, d) {
    var doc = w.document,
      lvl = learnLevel();
    if (!lvl) return;
    var G = glossary(d),
      known = knownSet();
    var ok = function (k) {
      return G[k] && known.indexOf(k) < 0 && !(lvl === 'intermediate' && G[k].basic);
    };
    var seen = {};
    Array.prototype.forEach.call(
      doc.querySelectorAll('main th, main h2 .st, header .kv, main .tile .l, main h3.rh'),
      function (el) {
        if (el.querySelector('.xi')) return;
        var label = (
          el.childNodes[0] && el.childNodes[0].nodeType === 3 ? el.childNodes[0].nodeValue : el.textContent
        ).trim();
        for (var i = 0; i < XI_MAP.length; i++) {
          if (!XI_MAP[i][0].test(label)) continue;
          if (XI_MAP[i][1] === 'operating-round' && !el.closest('header')) return;
          var k = XI_MAP[i][1];
          if (k === 'operating-round' && d.live && d.live.isSR) k = 'stock-round';
          if (!ok(k)) return;
          var b = doc.createElement('button');
          b.className = 'xi';
          b.setAttribute('data-t', k);
          b.title = G[k].t + ': what is this?';
          b.textContent = 'ⓘ';
          if (el.tagName === 'SPAN' && el.classList.contains('kv')) {
            var bb = el.querySelector('b');
            el.insertBefore(b, bb);
          } else el.appendChild(b);
          seen[k] = 1;
          return;
        }
      }
    );
  }
  // a small pop-up next to an element (glossary terms, "why?" answers)
  function showPop(w, anchor, html, width) {
    var doc = w.document,
      old = doc.getElementById('xpop');
    if (old) old.remove();
    var pop = doc.createElement('div');
    pop.id = 'xpop';
    pop.innerHTML = html + '<div class="xb"><button class="lnk" data-x="close">close</button></div>';
    doc.body.appendChild(pop);
    var r = anchor.getBoundingClientRect(),
      pw = Math.min(width || 360, w.innerWidth - 16);
    pop.style.width = pw + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, w.innerWidth - pw - 8)) + 'px';
    pop.style.top =
      (r.bottom + 6 + pop.offsetHeight > w.innerHeight ? Math.max(8, r.top - pop.offsetHeight - 6) : r.bottom + 6) +
      'px';
    pop.onclick = function (ev) {
      if (ev.target.getAttribute && ev.target.getAttribute('data-x') === 'close') pop.remove();
    };
  }
  // the pop-up that explains one glossary term, with this game's own numbers
  function showTerm(w, d, k, anchor) {
    var doc = w.document,
      G = glossary(d),
      t = G[k];
    if (!t) return;
    var old = doc.getElementById('xpop');
    if (old) old.remove();
    var pop = doc.createElement('div');
    pop.id = 'xpop';
    pop.innerHTML =
      '<b>' +
      esc(t.t) +
      '</b><p>' +
      esc(t.x) +
      '</p><div class="xb"><button class="lnk" data-x="got">got it, hide this ⓘ</button> <button class="lnk" data-x="gl">open the glossary</button> <button class="lnk" data-x="cc">concept cards</button> <button class="lnk" data-x="close">close</button></div>';
    doc.body.appendChild(pop);
    var r = anchor.getBoundingClientRect(),
      pw = Math.min(360, w.innerWidth - 16);
    pop.style.width = pw + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, w.innerWidth - pw - 8)) + 'px';
    pop.style.top =
      (r.bottom + 6 + pop.offsetHeight > w.innerHeight ? Math.max(8, r.top - pop.offsetHeight - 6) : r.bottom + 6) +
      'px';
    pop.onclick = function (ev) {
      var x = ev.target.getAttribute && ev.target.getAttribute('data-x');
      if (!x) return;
      pop.remove();
      if (x === 'got') {
        setKnown(k, true);
        Array.prototype.forEach.call(doc.querySelectorAll('.xi[data-t="' + k + '"]'), function (b) {
          b.remove();
        });
      }
      if (x === 'gl') showGlossary(w, d, k);
      if (x === 'cc') {
        showLearn(w, d, 'concepts');
        var cc = doc.querySelector('#learn .ccard[data-k="' + k + '"]');
        if (cc) {
          cc.classList.add('hl');
          cc.scrollIntoView({ block: 'center' });
        }
      }
    };
  }
  // the full glossary panel, opened at one term if given
  function showGlossary(w, d, focus) {
    var doc = w.document,
      old = doc.getElementById('gloss');
    if (old) {
      old.remove();
      if (!focus) return;
    }
    var G = glossary(d),
      keys = Object.keys(G).sort(function (a, b) {
        return G[a].t.localeCompare(G[b].t);
      }),
      known = knownSet(),
      I = d.info || {};
    var o = doc.createElement('div');
    o.id = 'gloss';
    o.innerHTML =
      '<div role="dialog" aria-label="Glossary"><div class="gh2"><b style="font-size:14px">Glossary · ' +
      esc(d.title) +
      '</b><button class="lnk" data-x="close">close</button></div>' +
      '<input id="gl-s" placeholder="Search terms…" autocomplete="off">' +
      '<p class="sub" style="margin:6px 0">Explanations use this game\'s own numbers where they matter. ' +
      (I.rulesUrl ? '<a href="' + esc(I.rulesUrl) + '" target="_blank" rel="noopener">Official rules</a>' : '') +
      (I.rulesUrl && I.wikiUrl ? ' · ' : '') +
      (I.wikiUrl ? '<a href="' + esc(I.wikiUrl) + '" target="_blank" rel="noopener">18xx.games wiki page</a>' : '') +
      (known.length
        ? ' · <button class="lnk" data-x="reset">show the ' + known.length + ' hidden ⓘ again</button>'
        : '') +
      '</p><div class="gll">' +
      keys
        .map(function (k) {
          return (
            '<div class="gi" data-k="' +
            k +
            '" data-s="' +
            esc((G[k].t + ' ' + G[k].x).toLowerCase()) +
            '"><b>' +
            esc(G[k].t) +
            '</b>' +
            (G[k].basic ? '' : ' <small class="pill">intermediate</small>') +
            '<p>' +
            esc(G[k].x) +
            '</p></div>'
          );
        })
        .join('') +
      '</div></div>';
    o.onclick = function (ev) {
      if (ev.target === o) {
        o.remove();
        return;
      }
      var x = ev.target.getAttribute && ev.target.getAttribute('data-x');
      if (x === 'close') o.remove();
      if (x === 'reset') {
        lsSet('xxStats.known', '[]');
        o.remove();
        rerender();
      }
    };
    doc.body.appendChild(o);
    var inp = o.querySelector('#gl-s');
    inp.oninput = function () {
      var q = inp.value.toLowerCase().trim();
      Array.prototype.forEach.call(o.querySelectorAll('.gi'), function (g) {
        g.hidden = !!q && g.getAttribute('data-s').indexOf(q) < 0;
      });
    };
    if (focus) {
      var f = o.querySelector('.gi[data-k="' + focus + '"]');
      if (f) {
        f.classList.add('hl');
        f.scrollIntoView({ block: 'center' });
      }
    } else inp.focus();
  }
  // Round banner: what kind of round this is, what can be decided in it, and what comes next
  function roundBanner(d, me) {
    var lvl = learnLevel();
    if (!lvl || d.finished || !d.live) return '';
    var L = d.live,
      txt,
      cur = (d.phases || []).filter(function (p) {
        return p.status === 'current';
      })[0];
    if (L.isSR)
      txt =
        '<b>Stock round.</b> Players take turns: buy a share (usually one per turn), start a company at a par price, or sell shares (selling moves the price down). Everyone passing in a row ends the round. Then the operating rounds start, highest share price first.' +
        (L.priority ? ' Priority deal: <b>' + esc(L.priority) + '</b>.' : '');
    else if (L.isOR)
      txt =
        '<b>Operating round ' +
        (L.orNum || '') +
        (L.orsInSet ? ' of ' + L.orsInSet : '') +
        '.</b> Each company in turn: lay or upgrade a tile → place a station → run its trains → pay out or withhold → buy trains. The president makes the choices.' +
        (L.orsInSet && L.orNum === L.orsInSet ? ' A stock round comes next.' : '');
    else if (/Merger|Conversion/i.test(d.roundLabel))
      txt =
        '<b>' +
        esc(d.roundLabel) +
        '.</b> Each company in turn may grow (convert from 2 to 5 or from 5 to 10 shares, which puts new shares up for sale) or merge with another company of the same president. An Acquisition round follows.';
    else if (/Acquisition/i.test(d.roundLabel))
      txt =
        '<b>' +
        esc(d.roundLabel) +
        '.</b> Companies in the liquidation zone are auctioned by the bank, companies in the acquisition zone are offered to other companies, and presidents may put a company up for sale. The winning bid is shared out per share; shorts pay it. See <b>Loans, shorts and takeovers</b>.';
    else
      txt =
        '<b>' +
        esc(d.roundLabel) +
        '.</b> A special round of this title, often an auction of private companies or minors: players bid or buy in turn.';
    if (lvl === 'intermediate' && !L.isSR && !L.isOR && !/Merger|Conversion|Acquisition/i.test(d.roundLabel)) return '';
    var tip = '';
    if (lvl === 'beginner' && cur)
      tip =
        '<br><span style="color:var(--text-muted)">Phase ' +
        esc(cur.name) +
        (cur.trainLimit ? ' · train limit ' + esc(cur.trainLimit) : '') +
        (cur.ors ? ' · ' + esc(cur.ors) + ' ORs per set' : '') +
        (d.nextTrain ? ' · next train ' + esc(d.nextTrain.name) + ' ' + esc(d.money(d.nextTrain.price)) : '') +
        '. Press ⓘ next to a word for what it means, or open the 📖 Glossary (key G) or 📘 Learn this title (key L) in the ⋯ menu.</span>';
    return '<div id="rbanner" class="rbanner">🎓 ' + txt + tip + '</div>';
  }
  // Beginner layout: only the essentials open, Now first; your own layout is kept so you can go back
  var BEGIN_LAYOUT = {
    order: [
      'now',
      'watch-outs',
      'standings',
      'stock-round-helper',
      'what-just-happened',
      'stock-market',
      'corporations',
      'trains-phases-bank',
      'routes-revenue',
      'game-end-clock',
      'threat-radar'
    ],
    collapsed: ['threat-radar', 'game-end-clock', 'minors-private-companies', 'tile-manifest', 'game-info'],
    gc: ['money', 'history', 'analysis'],
    dock: []
  };

  // ---------- Learning mode: your turn in plain words ------------------------------------------------
  // Plain words for the engine's action types. Unknown types are shown with their own name.
  var ACT_WORDS = {
    buy_shares: ['Buy a share', 'from the company (initial offering) or from the bank pool'],
    sell_shares: ['Sell shares', 'the price drops; you may not sell in the first stock round in many titles'],
    par: ['Start a company', "choose its par price and buy the president's certificate"],
    pass: ['Pass', 'do nothing more this turn'],
    bid: ['Bid', 'on what is up for auction'],
    lay_tile: ['Lay or upgrade a tile', 'extend or improve the track your company can use'],
    place_token: ['Place a station', 'in a city your routes can reach; it costs money and blocks others'],
    run_routes: ['Run the trains', 'pick routes for each train; the site can suggest the best ones'],
    dividend: ['Pay out or withhold', 'give the revenue to shareholders, or keep it for trains'],
    buy_train: ['Buy a train', 'from the bank, the bank pool, or another company'],
    discard_train: ['Discard a train', 'over the train limit'],
    buy_company: ['Buy a private company', 'from its owner, within the allowed price range'],
    take_loan: ['Take a loan', 'money now, interest every operating round'],
    payoff_loan: ['Pay off a loan', ''],
    short: ['Short a share', 'sell a share you do not own, to buy back later'],
    merge: ['Merge', 'combine with another company'],
    choose: ['Make a choice', 'the rules ask you to pick an option'],
    assign: ['Assign a bonus', "put a private company's marker on the map"],
    bankrupt: ['Declare bankruptcy', 'only when nothing else is possible'],
    offer: ['Offer a company for sale', 'put a company you run up for sale to the other companies'],
    remove_token: ['Remove a station', 'over the station limit after a takeover'],
    sell_company: ['Sell a private company', ''],
    swap_train: ['Swap a train', ''],
    convert: ['Convert the company', 'change its size'],
    scrap_train: ['Scrap a train', ''],
    reassign_trains: ['Move trains', 'between companies'],
    undo: null,
    redo: null,
    message: null,
    log: null,
    program_auto_pass: null,
    end_game: null,
    hybrid: null,
    buy_power: ['Buy power', '']
  };
  // Short, hand-written notes on what is special in a title (the rest comes from the engine)
  var TITLE_NOTES = {
    '1846': [
      'Companies get money for every share bought from them (incremental capitalization), and can issue or redeem shares during their turn.',
      'Routes from an east off-board to a west off-board earn an extra East-West bonus (shown as "+ E/W").',
      'Private companies are drafted at the start; the minors (Michigan Southern, Big 4) run on their own for a while.',
      'Private bonuses such as the Mail Contract and Meat Packing add revenue to the company that owns them.',
      'The game usually ends when the bank breaks; watch the bank in the Game end tile.'
    ],
    '1862': [
      'Each train level comes in variants (Express, Freight, Local) chosen when you buy it; the coloured dot shows which.',
      'Parliamentary obligations: companies are chartered through obligations bought from the bank.',
      'The game ends when the bank breaks or the last train is bought (the current set of ORs is finished).'
    ],
    '1849: Kingdom of the Two Sicilies': [
      'An expansion of 1849 (Sicily) onto a larger map of southern Italy, with two more companies.',
      'Companies become available in a fixed, random order: you can only start the next one in line.',
      'Hex trains (4H, 6H, … 16H) count the hex edges they cross, not the stops; every town and city on the way pays. Narrow gauge edges count double; the R6H counts narrow gauge as 1 and broad gauge as 2.',
      'A company moves right on the market only if its revenue is at least its share price; otherwise it moves left.',
      'At the end of a stock round, a company with shares in the bank pool drops one step; one with none in the pool or treasury rises.',
      "Each company's last certificate is a 20% share, bought after its 10% shares in the same place.",
      'Station tokens are paid for when the company starts, so placing them later is free.',
      'A company whose price falls into the closed box, or that loses its only station, is removed and goes to the back of the queue to start again.',
      'Ports: a route may start or end at a port but not run through it.'
    ],
    'The Old Prince 1871': [
      'The PEIR (Prince Edward Island Railway) is a special company: it has no share price, always operates last, its shares cannot be sold, and it splits off into ordinary companies over the game as their PEIR shares float.',
      'Two PEIR companies are drawn at setup: the Mainline starts floated, the Shortline needs one more 10% share before it operates.',
      'The Union Bank is a private company its owner acts for: once per stock round they may buy a certificate or start a company with its money, topping it up themselves. At the end its cash and shares go to the owner.',
      'H trains (2H–6H) count hexes: a 6H may cross six hex edges, stopping at every town and city on the way. + trains (2+, 3+, 4+) count cities or off-boards, with the towns between them free. The 7 runs to seven stops, the D has no limit.',
      'New companies start from a tranche chart: the next tranche opens only when the current one is full and every company in it has operated or sold out. Starting prices fall as the trains advance.',
      'A president with at least four shares of a floated company that has two stations may split off a branch company, sharing out cash, trains and shares.',
      'Selling moves the price down once per sale, not per share, and you may sell at most 30% of one company in a turn.',
      'Private companies close on the first 4+ (except the Union Bank). After the first D, the game finishes that set of ORs, then one last stock round and three more ORs. PEIR shares count $80 each at the end.'
    ],
    '1817': [
      'Companies start small (2 shares) and can grow (5, then 10 shares).',
      'Companies take loans, paying interest every OR; too much debt and a low price can force liquidation.',
      'You may short shares: a short pays the dividend instead of receiving it, and must be closed later.',
      'A merger and acquisition round lets companies merge or buy each other.',
      'A president never pays for a train: a company that ends its turn without one is liquidated.',
      'At the end of each operating round the next train is exported (removed), even if nobody buys it.'
    ]
  };
  var STATION_NOTE =
    "Stations: a company's routes must start from one of its own stations, and a city whose slots are all taken by other companies cannot be run through. Placing a station early in a busy city can block a rival.";
  // each company's train money: what it has, the cheapest train, and how long withholding would take to get there
  function trainEconomics(d, me, m) {
    var cheapest = d.cheapest,
      mk = {};
    ((d.live && d.live.market) || []).forEach(function (x) {
      mk[x.name] = x;
    });
    var open = d.corps.filter(function (c) {
      return !c.closed && c.price != null && c.floated !== false;
    });
    if (me)
      open.sort(function (a, b) {
        return (b.president === me ? 1 : 0) - (a.president === me ? 1 : 0);
      });
    return open
      .map(function (c) {
        var t =
          c.trains
            .map(function (x) {
              return x.name;
            })
            .join(', ') || 'no trains';
        var rust = (c.rustIn || []).filter(function (x) {
            return x >= 0;
          }),
          nextRust = rust.length ? Math.min.apply(null, rust) : null;
        var line =
          sqw(c.color) +
          '<b>' +
          esc(c.name) +
          '</b>' +
          (me && c.president === me ? ' <span class="mename">yours</span>' : '') +
          ' has ' +
          esc(m(c.cash)) +
          ' and runs ' +
          esc(t) +
          '. ';
        if (nextRust != null)
          line +=
            (rust.length === c.trains.length ? 'All its trains rust' : rust.length + ' of them rust') +
            ' ' +
            (nextRust === 1 ? 'on the next train bought' : 'in ' + nextRust + ' train buys') +
            '. ';
        if (cheapest) {
          var gap = cheapest.price - c.cash,
            rev = mk[c.name] && mk[c.name].estRevenue;
          if (gap <= 0)
            line +=
              'It can already afford the cheapest train (' + esc(cheapest.name) + ', ' + esc(m(cheapest.price)) + ').';
          else
            line +=
              'It is ' +
              esc(m(gap)) +
              ' short of the cheapest train' +
              (rev
                ? '; withholding its last revenue (' +
                  esc(m(rev)) +
                  ') it would get there in about ' +
                  Math.ceil(gap / rev) +
                  ' OR' +
                  (Math.ceil(gap / rev) === 1 ? '' : 's')
                : '') +
              (c.trainless ? '. <span class="st-crit">With no train, its president must help pay.</span>' : '.');
        }
        return (
          '<li' +
          (me && c.president === me && (c.trainless || (nextRust === 1 && rust.length === c.trains.length))
            ? ' class="wo3"'
            : '') +
          '>' +
          line +
          '</li>'
        );
      })
      .join('');
  }
  // Your turn, explained (Learning mode): what the rules allow now, the steps of the turn, what the next train changes
  function yourTurnCard(d, me, m) {
    var lvl = learnLevel();
    if (!lvl || d.finished || !d.live) return '';
    var L = d.live,
      T = L.turn,
      h = [];
    if (T && T.entity) {
      var mineNow = me && (T.entity === me || T.owner === me) && !d.tt;
      var who =
        T.entType === 'corporation'
          ? '<b>' + esc(T.entity) + '</b> (president ' + esc(T.owner) + ')'
          : '<b>' + esc(T.entity) + '</b>';
      var tc =
        T.entType === 'corporation'
          ? d.corps.filter(function (c) {
              return c.name === T.entity;
            })[0]
          : null;
      var acts = T.actions.filter(function (a) {
        return (
          ACT_WORDS[a] !== null &&
          !/^program_/.test(a) &&
          (a !== 'bankrupt' || (tc && tc.buy && tc.buy.kind === 'stuck'))
        );
      });
      h.push(
        '<p class="nowline" style="font-size:13px">' +
          (mineNow ? '<span class="pill yours">● Your turn</span> ' : '') +
          who +
          ' is to act' +
          (T.desc ? ': <i>' + esc(T.desc) + '</i>' : '') +
          '.</p>'
      );
      // with JNN-Engine open, the choices (each explained) are listed there, not twice
      if (acts.length && engineOpen())
        h.push(
          '<p class="sub" style="margin:4px 0 0">Make the move in the JNN-Engine window, where each of your choices is listed and explained.</p>'
        );
      else if (acts.length)
        h.push(
          '<h3 class="rh">What the rules allow right now</h3><ul class="wo">' +
            acts
              .map(function (a) {
                var w2 = ACT_WORDS[a] || [a.replace(/_/g, ' '), ''];
                if (T.entType === 'corporation' && a === 'sell_shares')
                  w2 = [
                    'Issue shares',
                    'the company sells some of its own shares to the bank pool for cash; the price usually drops'
                  ];
                if (T.entType === 'corporation' && a === 'buy_shares')
                  w2 = ['Redeem shares', 'the company buys its own shares back from the bank pool'];
                return '<li><b>' + esc(w2[0]) + '</b>' + (w2[1] ? ' — ' + esc(w2[1]) : '') + '</li>';
              })
              .join('') +
            '</ul><p class="sub" style="margin:4px 0 0">' +
            (engineOpen()
              ? 'Make the move in the JNN-Engine window; this window only explains.'
              : 'Make the move on the 18xx.games page; this window only explains.') +
            '</p>'
        );
      // operating turn steps
      if (L.isOR) {
        var SEQ = [
          ['Track', 'Lay track'],
          ['Token', 'Station'],
          ['Route', 'Run trains'],
          ['Dividend', 'Pay or withhold'],
          ['Train', 'Buy trains']
        ];
        var curI = -1,
          curJ = -1;
        SEQ.forEach(function (q, i) {
          if (T.step.indexOf(q[0]) >= 0) {
            if (curI < 0) curI = i;
            curJ = i;
          }
        });
        if (curI < 0 && /Track|Tile/i.test(T.step)) curI = curJ = 0;
        h.push(
          '<h3 class="rh">Steps of this company\'s turn</h3><div class="steps">' +
            SEQ.map(function (q, i) {
              return (
                '<span class="stp' +
                (i < curI ? ' done' : i >= curI && i <= curJ ? ' cur' : '') +
                '">' +
                (i + 1) +
                ' ' +
                q[1] +
                '</span>'
              );
            }).join('<span class="sar">→</span>') +
            '</div>' +
            (curI < 0 && T.step
              ? '<p class="sub" style="margin:4px 0 0">Now in a special step: ' + esc(T.desc || T.step) + '.</p>'
              : '')
        );
      }
    }
    // next train preview
    var nb = nextBuyEffects(d),
      nt = d.nextTrain;
    if (nt) {
      var nxt = (d.phases || []).filter(function (p) {
        return p.status === 'future' && p.inPurchases === 1;
      })[0];
      var cur = (d.phases || []).filter(function (p) {
        return p.status === 'current';
      })[0];
      var bits = [];
      if (nxt) {
        bits.push('phase <b>' + esc(nxt.name) + '</b> starts');
        if (cur && nxt.trainLimit && nxt.trainLimit !== cur.trainLimit)
          bits.push(
            'the train limit changes from ' +
              esc(cur.trainLimit) +
              ' to ' +
              esc(nxt.trainLimit) +
              ' (extra trains must be discarded)'
          );
        if (cur && nxt.ors && nxt.ors !== cur.ors)
          bits.push('there will be ' + esc(nxt.ors) + ' operating rounds per set instead of ' + esc(cur.ors));
      }
      nb.rust.forEach(function (x) {
        bits.push(
          sqw(x.c.color) +
            '<b>' +
            esc(x.c.name) +
            '</b> loses ' +
            x.lost +
            ' train' +
            (x.lost === 1 ? '' : 's') +
            ' to rust' +
            (x.left === 0 ? ' <span class="st-crit">and is left with none</span>' : '')
        );
      });
      nb.obs.forEach(function (x) {
        bits.push(
          sqw(x.c.color) +
            '<b>' +
            esc(x.c.name) +
            '</b> has ' +
            x.n +
            ' train' +
            (x.n === 1 ? '' : 's') +
            ' become obsolete'
        );
      });
      h.push(
        '<h3 class="rh">If the next train (' +
          esc(nt.name) +
          ', ' +
          esc(m(nt.price)) +
          ') is bought</h3>' +
          (bits.length
            ? '<ul class="wo">' +
              bits
                .map(function (b) {
                  return '<li>' + b + '</li>';
                })
                .join('') +
              '</ul>'
            : '<p>Nothing changes except one train fewer in the bank.</p>')
      );
    }
    var te = trainEconomics(d, me, m);
    if (te)
      h.push(
        '<details class="d2"' +
          (lvl === 'beginner' ? ' open' : '') +
          '><summary class="rh" style="cursor:pointer;font-weight:600">Trains and money, company by company</summary><ul class="wo">' +
          te +
          '</ul></details>'
      );
    var notes = (TITLE_NOTES[d.title] || []).slice();
    if (lvl === 'beginner' || notes.length)
      h.push(
        '<details class="d2"' +
          (lvl === 'beginner' ? ' open' : '') +
          '><summary class="rh" style="cursor:pointer;font-weight:600">Good to know in ' +
          esc(d.title) +
          '</summary><ul class="wo">' +
          notes
            .concat(lvl === 'beginner' ? [STATION_NOTE] : [])
            .map(function (n) {
              return '<li>' + esc(n) + '</li>';
            })
            .join('') +
          (d.notes && d.notes.length
            ? d.notes
                .map(function (n) {
                  return '<li>' + esc(n) + '</li>';
                })
                .join('')
            : '') +
          '</ul></details>'
      );
    if (!h.length) return '';
    return (
      '<section class="card wide"><h2>Your turn, explained</h2><p class="sub">Learning mode: what can be done now, the steps of the turn, what the next train changes, and each company\'s train money.</p>' +
      h.join('') +
      '</section>'
    );
  }
  // Red flags: anything about to hurt *you* gets a red outline everywhere it appears
  function redFlags(w, d, me) {
    if (!learnLevel() || !me || d.finished) return;
    var doc = w.document,
      nb = nextBuyEffects(d),
      bad = {};
    nb.rust.forEach(function (x) {
      if (x.c.president === me && x.left === 0) bad[x.c.name] = 'its trains all rust on the next train bought';
    });
    d.corps.forEach(function (c) {
      if (c.president === me && !c.closed && c.buy && (c.buy.kind === 'stuck' || c.buy.kind === 'emergency'))
        bad[c.name] = 'it has no train money: you will have to pay';
    });
    dumpRisks(d).forEach(function (x) {
      if (x.to === me && x.bad) bad[x.corp] = 'it could be dumped on you';
    });
    Object.keys(bad).forEach(function (cn) {
      Array.prototype.forEach.call(doc.querySelectorAll('[data-crow="' + cn.replace(/"/g, '') + '"]'), function (el) {
        el.classList.add('redflag');
        el.title = '⚠ ' + cn + ': ' + bad[cn];
      });
    });
    var meP = d.players.filter(function (p) {
      return p.name === me;
    })[0];
    if (meP && meP.certLimit && meP.certs > meP.certLimit)
      Array.prototype.forEach.call(doc.querySelectorAll('[data-prow="' + me.replace(/"/g, '') + '"]'), function (el) {
        el.classList.add('redflag');
        el.title = '⚠ over the certificate limit';
      });
  }

  // ---------- Learning mode: title primer, concept cards, how this title differs, rules of thumb ------------
  var WORDS_CAP = {
    full: 'Full capitalization: a company receives 10 times its par price when it floats.',
    incremental: 'Incremental capitalization: a company receives the money for each share as it is bought from it.'
  };
  var WORDS_SELL_AFTER = {
    first: 'Shares can be sold from the second stock round on.',
    operate: "A company's shares can be sold once it has operated.",
    any_time: 'Shares can be sold at any time.',
    p_any_operate: 'Shares can be sold once the company has operated (the president may sell earlier).'
  };
  var WORDS_SBO = {
    sell_buy_or_buy_sell: 'In a stock turn you may sell and then buy, or buy and then sell.',
    sell_buy: 'In a stock turn you sell first, then buy.',
    sell_buy_sell: 'In a stock turn you may sell, buy, and sell again.'
  };
  var WORDS_MOVE = {
    down_share: 'Each share sold moves the price down one row.',
    down_block: 'Each sale (any number of shares at once) moves the price down one row.',
    left_share: 'Each share sold moves the price left one step.',
    left_block: 'Each sale moves the price left one step.',
    none: 'Selling shares does not move the price.'
  };
  var WORDS_MUSTBUY = {
    route: 'A company with a route must own a train.',
    always: 'A company must always own a train.',
    never: 'A company is never forced to own a train.'
  };
  var WORDS_HOME = {
    operate: 'A company places its home station when it first operates.',
    float: 'A company places its home station when it floats.',
    par: 'A company places its home station when it is started.'
  };
  // Learn this title, first tab: how this title plays, with its own numbers
  function primerHtml(d) {
    var P = d.primer || {},
      m = d.money,
      I = d.info || {},
      h = [];
    var oneD = d.grid && d.grid.cells.length === 1;
    h.push(
      '<p>' +
        esc(d.title) +
        (P.designer ? ' by ' + esc(P.designer) : '') +
        (P.location ? ', set in ' + esc(P.location) : '') +
        '. ' +
        d.players.length +
        ' players in this game.' +
        (I.rulesUrl ? ' <a href="' + esc(I.rulesUrl) + '" target="_blank" rel="noopener">Official rules</a>' : '') +
        (I.wikiUrl
          ? ' · <a href="' + esc(I.wikiUrl) + '" target="_blank" rel="noopener">18xx.games wiki page</a>'
          : '') +
        '</p>'
    );
    var facts = [];
    if (P.bank) facts.push(['Bank', esc(m(P.bank))]);
    else if (P.bankUnlimited) facts.push(['Bank', 'unlimited (the bank never breaks; its balance can go below zero)']);
    if (P.startCash) facts.push(['Starting cash', esc(m(P.startCash)) + ' each']);
    if (P.certLimit || (d.players[0] && d.players[0].certLimit))
      facts.push(['Certificate limit', String(P.certLimit || d.players[0].certLimit)]);
    facts.push(['Market', oneD ? 'single row' : 'grid (' + d.grid.cells.length + ' rows)']);
    if (P.poolLimit) facts.push(['Bank pool limit', P.poolLimit + '% of a company']);
    facts.push([
      'Companies',
      (P.corps || []).length + (P.minors ? ' plus ' + P.minors + ' minors' : '') + (P.hasLoans ? ', with loans' : '')
    ]);
    h.push(
      '<div class="tw"><table class="tight"><tbody>' +
        facts
          .map(function (f) {
            return '<tr><td>' + f[0] + '</td><td style="text-align:left">' + f[1] + '</td></tr>';
          })
          .join('') +
        '</tbody></table></div>'
    );
    var mv = WORDS_MOVE[P.sellMovement];
    if (mv && oneD) mv = mv.replace('down one row', 'left one step');
    var rules = [
      WORDS_CAP[P.capitalization],
      WORDS_SELL_AFTER[P.sellAfter],
      WORDS_SBO[P.sellBuyOrder],
      mv,
      WORDS_MUSTBUY[P.mustBuyTrain],
      WORDS_HOME[P.homeToken],
      P.turnSellLimit ? 'You may sell at most ' + P.turnSellLimit + '% of one company in a stock turn.' : null
    ].filter(Boolean);
    if (rules.length)
      h.push(
        '<h3 class="rh">How shares and companies work here</h3><ul class="wo">' +
          rules
            .map(function (r) {
              return '<li>' + esc(r) + '</li>';
            })
            .join('') +
          '</ul>'
      );
    // trains
    var TG = d.trainGroups || [];
    if (TG.length)
      h.push(
        '<h3 class="rh">Trains, in the order they are bought</h3><div class="tw"><table class="tight"><thead><tr><th>Train</th><th>Variants</th><th>Price</th><th>How many</th><th>Rusts when</th><th>Obsolete when</th></tr></thead><tbody>' +
          TG.map(function (g) {
            return (
              '<tr><td><b>' +
              esc(g.sym) +
              '</b></td><td>' +
              esc(
                g.names
                  .filter(function (n) {
                    return n !== g.sym;
                  })
                  .join(', ') || '—'
              ) +
              '</td><td>' +
              esc(m(g.price)) +
              '</td><td>' +
              (g.unlimited ? '∞' : g.total) +
              '</td><td>' +
              (g.rustsOn ? 'first ' + esc(g.rustsOn) + ' is bought' : '—') +
              '</td><td>' +
              (g.obsoleteOn ? 'first ' + esc(g.obsoleteOn) : '—') +
              '</td></tr>'
            );
          }).join('') +
          '</tbody></table></div>'
      );
    // phases
    var PH = d.phases || [];
    if (PH.length)
      h.push(
        '<h3 class="rh">Phases</h3><div class="tw"><table class="tight"><thead><tr><th>Phase</th><th>Starts with</th><th>Tiles</th><th>Train limit</th><th>ORs per set</th></tr></thead><tbody>' +
          PH.map(function (p) {
            return (
              '<tr' +
              (p.status === 'current' ? ' class="merow"' : '') +
              '><td><b>' +
              esc(p.name) +
              '</b>' +
              (p.status === 'current' ? ' <small>now</small>' : '') +
              '</td><td>' +
              esc(p.on.join(', ') || 'start') +
              '</td><td style="text-align:left">' +
              (p.tiles || [])
                .map(function (c) {
                  return '<i class="sw" style="background:' + (TILE_FILL[c] || '#888') + '"></i>';
                })
                .join('') +
              esc((p.tiles || []).join(', ')) +
              '</td><td>' +
              esc(p.trainLimit) +
              '</td><td>' +
              esc(p.ors) +
              '</td></tr>'
            );
          }).join('') +
          '</tbody></table></div>'
      );
    if (I.ends && I.ends.length)
      h.push(
        '<h3 class="rh">The game ends when</h3><ul class="wo">' +
          I.ends
            .map(function (e) {
              return '<li>' + esc(e) + '</li>';
            })
            .join('') +
          '</ul>'
      );
    var CO = (P.companies || []).filter(function (c) {
      return c.desc && !/^Pass\b/.test(c.sym) && !/^Pass\b/.test(c.name);
    });
    if (CO.length)
      h.push(
        '<h3 class="rh">Private companies and their powers</h3><div class="tw"><table class="tight"><thead><tr><th>Company</th><th>Cost</th><th>Income</th><th style="text-align:left">What it does</th></tr></thead><tbody>' +
          CO.map(function (c) {
            return (
              '<tr><td><b>' +
              esc(c.sym) +
              '</b><br><small>' +
              esc(c.name) +
              '</small></td><td>' +
              (c.value ? esc(m(c.value)) : '—') +
              '</td><td>' +
              (c.revenue ? esc(m(c.revenue)) : '—') +
              '</td><td style="text-align:left;white-space:normal;font-weight:400">' +
              esc(c.desc) +
              '</td></tr>'
            );
          }).join('') +
          '</tbody></table></div>'
      );
    return h.join('');
  }
  // Small diagrams for the concept cards (plain SVG, colours from the theme)
  function svgBox(w, h, inner) {
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" class="csvg" role="img">' + inner + '</svg>';
  }
  // one labelled bar for the small explanation drawings
  function svgBar(x, y, wd, label, col, txt) {
    return (
      '<rect x="' +
      x +
      '" y="' +
      y +
      '" width="' +
      wd +
      '" height="18" rx="4" fill="' +
      col +
      '"/>' +
      (label
        ? '<text x="' +
          (x + 6) +
          '" y="' +
          (y + 13) +
          '" font-size="11" fill="' +
          (txt || '#fff') +
          '">' +
          label +
          '</text>'
        : '')
    );
  }
  // Learn this title, concepts tab: the main ideas, each with a small drawing
  function conceptsHtml(d) {
    var m = d.money,
      cards = [],
      TG = d.trainGroups || [],
      A = 'var(--accent)',
      MU = 'var(--text-muted)',
      TX = 'var(--text-primary)',
      CR = 'var(--crit)',
      GD = 'var(--good)';
    var t = function (x, y, str, col, sz, anchor) {
      return (
        '<text x="' +
        x +
        '" y="' +
        y +
        '" font-size="' +
        (sz || 11) +
        '" fill="' +
        (col || TX) +
        '"' +
        (anchor ? ' text-anchor="' + anchor + '"' : '') +
        '>' +
        esc(str) +
        '</text>'
      );
    };
    // presidency
    cards.push([
      'president',
      'Presidency',
      "The player with the most shares runs the company. If someone else gets more, the presidency (and the 20% president's certificate) passes to them.",
      svgBox(
        330,
        70,
        t(0, 14, 'Before', MU) +
          svgBar(92, 2, 110, 'Anna 30% ★', A) +
          svgBar(206, 2, 76, 'Ben 20%', '#888') +
          t(0, 50, 'Ben buys 2', MU) +
          svgBar(92, 38, 110, 'Anna 30%', '#888') +
          svgBar(206, 38, 110, 'Ben 40% ★', A)
      )
    ]);
    // dump
    cards.push([
      'dump',
      'Dumping a company',
      "A president can sell until another player holds more, and that player becomes president, with the company's debts and missing trains. Holding 20% or more of a weak company is a risk.",
      svgBox(
        330,
        70,
        t(0, 14, 'Before', MU) +
          svgBar(92, 2, 150, 'Anna 50% ★', A) +
          svgBar(246, 2, 70, 'You 20%', '#888') +
          t(0, 50, 'Anna sells 40%', MU) +
          svgBar(92, 38, 44, '10%', '#888') +
          svgBar(140, 38, 84, 'You 20% ★', CR)
      )
    ]);
    // rust (with this title's first rust)
    var r1 = TG.filter(function (g) {
      return g.rustsOn;
    })[0];
    if (r1)
      cards.push([
        'rust',
        'Rusting',
        'Buying the first train of a new type can remove older trains from the game at once. A company left with no train must buy one.',
        svgBox(
          300,
          60,
          svgBar(0, 8, 70, 'train ' + r1.sym, '#888') +
            t(80, 21, '←  removed when the first', MU) +
            svgBar(210, 8, 80, 'train ' + r1.rustsOn, A) +
            t(0, 52, 'In ' + d.title + ': the ' + r1.sym + ' rusts when the first ' + r1.rustsOn + ' is bought.', TX)
        )
      ]);
    // pay or withhold, with real prices from a par square
    var sq = null;
    if (d.grid)
      d.grid.cells.forEach(function (row) {
        row.forEach(function (c) {
          if (!sq && c && c.mv && c.mv.right && c.mv.left && c.t.indexOf('par') >= 0) sq = c;
        });
      });
    if (sq)
      cards.push([
        'withhold',
        'Pay out or withhold',
        'Paying out gives the revenue to the shareholders and usually moves the price up; withholding keeps it for the company (often for a train) and usually moves it down.',
        svgBox(
          300,
          60,
          svgBar(10, 8, 80, m(sq.mv.left), CR) +
            svgBar(110, 8, 80, m(sq.p) + ' now', '#666') +
            svgBar(210, 8, 80, m(sq.mv.right), GD) +
            t(50, 46, '← withhold', CR, 11, 'middle') +
            t(250, 46, 'pay out →', GD, 11, 'middle')
        )
      ]);
    // certificate limit
    var cl = (d.players[0] || {}).certLimit;
    if (cl) {
      var dots = '';
      for (var i = 0; i < Math.min(cl, 20); i++)
        dots +=
          '<rect x="' + i * 14 + '" y="6" width="11" height="16" rx="2" fill="' + (i < cl - 2 ? A : '#555') + '"/>';
      cards.push([
        'cert-limit',
        'Certificate limit',
        'Every share and private company is a certificate. You may hold at most ' +
          cl +
          ' in this game; at the limit you cannot buy, and over it you must sell.',
        svgBox(300, 40, dots + t(0, 36, cl - 2 + ' of ' + cl + ' used', MU))
      ]);
    }
    // emergency train buy
    if (d.noEbuy && d.deal && d.deal.zones)
      cards.push([
        'liquidation',
        'No train means liquidation',
        'In this title a president never pays for a train. A company that ends its operating turn without one is liquidated: it stops operating and the bank auctions it to the other companies. A company that cannot pay its loan interest is liquidated too.',
        svgBox(300, 40, t(0, 24, 'no train at the end of its turn → liquidated → auctioned', MU))
      ]);
    else if (d.cheapest) {
      var pr = d.cheapest.price;
      cards.push([
        'trainless',
        'Emergency train buy',
        "A company that must own a train but has none, and too little cash, gets the rest from its president's own money. If even that is not enough, the president may have to sell shares.",
        svgBox(
          300,
          60,
          svgBar(0, 8, 90, 'treasury', '#666') +
            svgBar(94, 8, 130, 'president pays', CR) +
            t(232, 21, '= ' + m(pr), TX) +
            t(0, 50, 'The cheapest train now: ' + d.cheapest.name + ' for ' + m(pr) + '.', MU)
        )
      ]);
    }
    // stations
    cards.push([
      'token',
      'Stations block',
      'A city has a fixed number of station slots. When they are all taken, only the companies with a station there can run through it.',
      svgBox(
        300,
        60,
        '<circle cx="40" cy="30" r="22" fill="none" stroke="#888"/><circle cx="30" cy="30" r="8" fill="' +
          A +
          '"/><circle cx="50" cy="30" r="8" fill="' +
          GD +
          '"/>' +
          t(80, 26, 'full city: blue and green may run through,', MU) +
          t(80, 42, 'every other company is blocked here', MU)
      )
    ]);
    if (/^1817|^18USA/.test(d.title))
      cards.push([
        'short',
        'Short selling',
        'Selling a share you do not own. You pay the dividend instead of receiving it, and gain if the price falls before you buy it back.',
        svgBox(
          300,
          40,
          t(
            0,
            24,
            'sell short at ' +
              m(100) +
              ' → price falls to ' +
              m(60) +
              ' → buy back: +' +
              m(40) +
              ' (minus dividends paid)',
            MU
          )
        )
      ]);
    if (CONFIG[d.title] && CONFIG[d.title].trainClass) {
      var tc = CONFIG[d.title].trainClass;
      cards.push([
        'train',
        'Train variants',
        'In ' +
          d.title +
          ' each train level comes in variants, chosen when it is bought: ' +
          Object.keys(tc)
            .map(function (k) {
              return tc[k][0] + ' ' + tc[k][1] + ' (' + k + ')';
            })
            .join(', ') +
          '.',
        ''
      ]);
    }
    return (
      '<div class="ccards">' +
      cards
        .map(function (c) {
          return (
            '<div class="ccard" data-k="' +
            c[0] +
            '"><b>' +
            esc(c[1]) +
            '</b>' +
            c[3] +
            '<p>' +
            esc(c[2]) +
            '</p></div>'
          );
        })
        .join('') +
      '</div>'
    );
  }
  // How this title differs from a classic 1830-style game: read from the engine, plus the hand-written notes
  function differsHtml(d) {
    var P = d.primer || {},
      out = [],
      TG = d.trainGroups || [],
      oneD = d.grid && d.grid.cells.length === 1;
    if (d.title === '1830')
      return '<p>1830 is the classic the comparison uses, so there is nothing to compare here. See the primer for its numbers.</p>';
    var hand = (TITLE_NOTES[d.title] || []).join(' ');
    if (P.capitalization === 'incremental' && !/incremental/i.test(hand))
      out.push(
        'Companies are paid per share as shares are bought from them (incremental), not 10× par when they float as in 1830.'
      );
    if (oneD)
      out.push(
        'The stock market is a single row: payouts move right, withholds and sales move left. 1830 uses a grid where sales move down.'
      );
    if (P.sellAfter && P.sellAfter !== 'first' && WORDS_SELL_AFTER[P.sellAfter])
      out.push(WORDS_SELL_AFTER[P.sellAfter]);
    if (P.sellBuyOrder && P.sellBuyOrder !== 'sell_buy_or_buy_sell' && WORDS_SBO[P.sellBuyOrder])
      out.push(WORDS_SBO[P.sellBuyOrder]);
    if (
      TG.some(function (g) {
        return g.obsoleteOn;
      })
    )
      out.push('Some trains become obsolete instead of rusting at once (1830 only rusts).');
    if (
      TG.some(function (g) {
        return g.names.length > 1;
      })
    )
      var vg = TG.filter(function (g) {
        return (
          g.names.filter(function (n) {
            return n !== g.sym;
          }).length > 0
        );
      })[0];
    if (vg)
      out.push(
        'Some trains can be bought as one of several variants (for example the ' +
          vg.sym +
          ' as ' +
          vg.names
            .filter(function (n) {
              return n !== vg.sym;
            })
            .join(' or ') +
          ').'
      );
    if (
      TG.some(function (g) {
        return g.unlimited;
      })
    )
      out.push('The last train type is unlimited.');
    if (P.minors) out.push('There are ' + P.minors + ' minor companies as well as the major ones.');
    if (P.hasLoans) out.push('Companies can take loans.');
    if (P.poolLimit && P.poolLimit !== 50)
      out.push('The bank pool may hold up to ' + P.poolLimit + '% of a company (50% in 1830).');
    if (P.turnSellLimit)
      out.push(
        'You may sell at most ' + P.turnSellLimit + '% of one company in a stock turn (no limit per turn in 1830).'
      );
    if (P.bankUnlimited)
      out.push('The bank has unlimited money, so it never breaks (in 1830 a broken bank ends the game).');
    (TITLE_NOTES[d.title] || []).forEach(function (n) {
      out.push(n);
    });
    return (
      '<p class="sub">Compared with 1830, the classic most 18xx games build on. Read from this title\'s rules engine' +
      (TITLE_NOTES[d.title] ? ', plus hand-written notes' : '') +
      '.</p>' +
      (out.length
        ? '<ul class="wo">' +
          out
            .map(function (x) {
              return '<li>' + esc(x) + '</li>';
            })
            .join('') +
          '</ul>'
        : "<p>No big differences found in the engine's settings.</p>")
    );
  }
  var THUMBS = {
    general: [
      'Count the trains before yours rust (Trains, phases & Bank) and keep money for the next one.',
      'Do not hold 20% or more of a company without train money unless you are ready to run it: it can be dumped on you.',
      'Priority deal matters most in the stock round just before a big train purchase.',
      'Selling shares drops the price; selling right after a payout keeps more of the dividend.',
      'A company that withholds now to buy a train can be worth more than one that pays out and ends up trainless.'
    ],
    '1846': [
      'East-West routes between the off-boards are usually the best earners; plan track toward them.',
      'Issuing shares can fund a train in a hurry, at the cost of a lower share price.',
      'The bank tends to break quickly once the late trains run; have your holdings where you want them before it does.',
      'Private companies and the two minors are early income; their bonuses (mail, meat, steamboat) can swing routes.'
    ],
    '1862': [
      'Pick the train variant that fits the routes your company can actually reach.',
      'Watch which charters (parliamentary obligations) are still available; they decide which companies can start.'
    ],
    '1849: Kingdom of the Two Sicilies': [
      'With hex trains, a long route through many small towns can beat a short one between big cities: count edges, not stops.',
      'Aim for revenue at least equal to your share price; falling short moves the price left even when you pay out.',
      'Avoid leaving shares in the bank pool at the end of a stock round: the price drops a step.',
      'Know which company starts next in the queue; buying into it early decides who runs it.'
    ],
    'The Old Prince 1871': [
      'PEIR shares cannot be sold and become 10% shares of the company they belong to when it floats: think of them as cheap entries into future companies.',
      'H trains reward dense track with many towns; + trains reward links between cities. Plan your track for the trains you expect to run.',
      'The Union Bank lets its owner start or buy into a company with outside money once per stock round; watch who holds it.',
      'Splitting off a branch can give you a second presidency, but it halves the parent shareholding of everyone.'
    ],
    '1817': [
      'Loans are cheap early, but interest grows and a low price with many loans can liquidate a company.',
      'A short pays you if the price falls, but you pay its dividends while it is open.',
      'Small 2-share companies are cheap to start and can grow into 5- and 10-share companies later.',
      'Watch how many steps a company is from the acquisition zone: every loan and every withheld dividend moves it one step closer.',
      'If your company is liquidated, you pay the loans its cash and the winning bid do not cover.'
    ]
  };
  // Learn this title, rules of thumb for this title
  function thumbsHtml(d) {
    var t = THUMBS[d.title] || [];
    return (
      '<p class="sub">Tips, not rules: experienced players disagree on all of them, and the right move depends on the table.</p>' +
      (t.length
        ? '<h3 class="rh">For ' +
          esc(d.title) +
          '</h3><ul class="wo">' +
          t
            .map(function (x) {
              return '<li>' + esc(x) + '</li>';
            })
            .join('') +
          '</ul>'
        : '<p>No title-specific tips yet for ' + esc(d.title) + '. Suggestions are welcome on GitHub.</p>') +
      '<h3 class="rh">For most 18xx games</h3><ul class="wo">' +
      THUMBS.general
        .map(function (x) {
          return '<li>' + esc(x) + '</li>';
        })
        .join('') +
      '</ul>'
    );
  }
  // the Learn this title panel, opened at a tab
  function showLearn(w, d, tab) {
    var doc = w.document,
      old = doc.getElementById('learn');
    if (old) {
      old.remove();
      if (!tab) return;
    }
    var TABS = [
      ['primer', 'Primer'],
      ['concepts', 'Concepts'],
      ['differs', 'How it differs'],
      ['thumbs', 'Rules of thumb']
    ];
    tab = tab || ST.learnTab || 'primer';
    var body = function (k) {
      return k === 'primer'
        ? primerHtml(d)
        : k === 'concepts'
          ? conceptsHtml(d)
          : k === 'differs'
            ? differsHtml(d)
            : thumbsHtml(d);
    };
    var o = doc.createElement('div');
    o.id = 'learn';
    o.innerHTML =
      '<div role="dialog" aria-label="Learn this title"><div class="gh2"><b style="font-size:14px">📘 Learn ' +
      esc(d.title) +
      '</b><span><button class="lnk" data-x="gl">📖 glossary</button> <button class="lnk" data-x="close">close</button></span></div><div class="tabs mtabs" style="margin:8px 0">' +
      TABS.map(function (t2) {
        return (
          '<button class="pill mtb' +
          (t2[0] === tab ? ' cur' : '') +
          '" data-tab="' +
          t2[0] +
          '">' +
          t2[1] +
          '</button>'
        );
      }).join('') +
      '</div><div class="lb">' +
      body(tab) +
      '</div></div>';
    o.onclick = function (ev) {
      if (ev.target === o) {
        o.remove();
        return;
      }
      var x = ev.target.getAttribute && ev.target.getAttribute('data-x'),
        tb = ev.target.getAttribute && ev.target.getAttribute('data-tab');
      if (x === 'close') o.remove();
      if (x === 'gl') {
        o.remove();
        showGlossary(w, d);
      }
      if (tb) {
        ST.learnTab = tb;
        o.querySelector('.lb').innerHTML = body(tb);
        Array.prototype.forEach.call(o.querySelectorAll('[data-tab]'), function (b) {
          b.classList.toggle('cur', b === ev.target);
        });
        o.querySelector('.lb').scrollTop = 0;
      }
    };
    doc.body.appendChild(o);
  }

  // ---------- Learning mode: teaching moments, captions, learning report, tour ------------------------------
  function frameOf(d, roundLabel) {
    if (!d.replay) return -1;
    var lab = String(roundLabel)
      .replace(/^Operating Round /, 'OR ')
      .replace(/^Stock Round /, 'SR ')
      .replace(/ \(of \d+\)$/, '');
    return d.replay.labels.indexOf(lab);
  }
  // The 5–8 decisions and events that shaped the game, each with why it mattered
  function teachMoments(d) {
    var AN = d.analysis || {},
      m = d.money,
      out = [],
      TG = d.trainGroups || [],
      tk = {};
    (d.ticker || []).forEach(function (t) {
      tk[t.name] = t;
    });
    // first train of a type that rusted or obsoleted others, or started a phase
    var firstBuy = {};
    (AN.trains || []).forEach(function (t) {
      if (t.depot && !firstBuy[t.train]) firstBuy[t.train] = t;
    });
    var byTrig = {};
    TG.forEach(function (g) {
      [
        ['rust', g.rustsOn],
        ['obs', g.obsoleteOn]
      ].forEach(function (pair) {
        var trig = pair[1];
        if (!trig) return;
        var tg = TG.filter(function (x) {
            return x.sym === trig || x.names.indexOf(trig) >= 0;
          })[0],
          fb = null;
        if (tg)
          [tg.sym].concat(tg.names).forEach(function (n) {
            if (!fb && firstBuy[n]) fb = firstBuy[n];
          });
        if (!fb) return;
        var e = byTrig[fb.id] || (byTrig[fb.id] = { fb: fb, tg: tg, rust: [], obs: [] });
        e[pair[0]].push(g.sym);
      });
    });
    Object.keys(byTrig).forEach(function (k) {
      var e = byTrig[k],
        fb = e.fb,
        tg = e.tg;
      var ph = (d.phases || []).filter(function (p) {
        return (
          tg &&
          (p.on.indexOf(tg.sym) >= 0 ||
            tg.names.some(function (n) {
              return p.on.indexOf(n) >= 0;
            }))
        );
      })[0];
      var eff = [];
      if (e.rust.length) eff.push('every ' + e.rust.join(' and ') + ' train in play rusted at once');
      if (e.obs.length) eff.push('the ' + e.obs.join(' and ') + ' trains became obsolete');
      if (ph) eff.push('phase ' + ph.name + ' began');
      out.push({
        f: frameOf(d, fb.round),
        icon: '🚂',
        title:
          fb.buyer +
          (fb.pres ? ' (' + fb.pres + ')' : '') +
          ' buys the first ' +
          fb.train +
          ' (' +
          String(fb.round).replace(/ \(of \d+\)$/, '') +
          ')',
        why:
          eff.join(', ').replace(/^./, function (c) {
            return c.toUpperCase();
          }) +
          '. Companies that relied on those trains had to find money for new ones, or run short. Timing a purchase like this against your rivals is one of the biggest levers in 18xx.'
      });
    });
    // lead changes: the last one decided the game
    var leads = (AN.moments || []).filter(function (x) {
      return x.kind === 'lead';
    });
    if (leads.length) {
      var ld = leads[leads.length - 1];
      out.push({
        f: ld.f,
        icon: '👑',
        title: ld.text,
        why:
          (d.finished
            ? 'The last lead change of the game: the leader from here on won. '
            : 'The latest lead change. ') +
          'Look at what the new leader did in the rounds before: which companies they held when those paid out.'
      });
    }
    // biggest single swing
    var gains = (AN.moments || [])
      .filter(function (x) {
        return x.kind === 'gain';
      })
      .sort(function (a, b) {
        return b.amt - a.amt;
      });
    if (gains[0])
      out.push({
        f: gains[0].f,
        icon: '📈',
        title: gains[0].text,
        why: 'The biggest jump in one round. Big jumps usually come from several of your companies paying out well at once, or a share price climbing several steps.'
      });
    // largest withhold
    var wh = (AN.withholds || []).slice().sort(function (a, b) {
      return b.rev - a.rev;
    })[0];
    if (wh)
      out.push({
        f: frameOf(d, wh.label),
        icon: '🛑',
        title: wh.corp + ' withholds ' + m(wh.rev) + ' (' + wh.label + ')' + (wh.pres ? ', president ' + wh.pres : ''),
        why: 'The shareholders got nothing that round and the share price usually drops. Withholding pays off when the money buys a train that earns more later; see Decisions review → Hindsight.'
      });
    // share sale that looked worst in hindsight (sold well below the final price)
    var sl = (AN.sales || [])
      .map(function (x) {
        var t = tk[x.corp];
        return { x: x, loss: t && t.price ? (t.price - x.per) * x.n : 0 };
      })
      .sort(function (a, b) {
        return b.loss - a.loss;
      })[0];
    if (sl && sl.loss > 0)
      out.push({
        f: frameOf(d, sl.x.round || sl.x.label || ''),
        icon: '💸',
        title: sl.x.who + ' sells ' + sl.x.n + ' ' + sl.x.corp + ' at ' + m(sl.x.per),
        why:
          'At the end of the ' +
          (d.finished ? 'game' : 'data') +
          ' those shares were worth ' +
          m(sl.loss) +
          " more. Selling raises cash and can hurt a rival's company, but it gives up later dividends and price gains."
      });
    // a price crash
    var cr = (AN.moments || []).filter(function (x) {
      return x.kind === 'crash';
    })[0];
    if (cr)
      out.push({
        f: cr.f,
        icon: '💥',
        title: cr.text,
        why: 'A falling price hurts every holder. It usually follows withholding, heavy selling, or a company left without trains.'
      });
    var run = (AN.moments || []).filter(function (x) {
      return x.kind === 'run';
    })[0];
    var runLab = run ? /\(((?:OR|SR) [\d.]+)/.exec(run.text) : null;
    if (run)
      out.push({
        f: runLab ? frameOf(d, runLab[1]) : -1,
        icon: '🛤',
        title: run.text,
        why: 'Long trains on good track through valuable cities (and bonuses such as off-boards) make the big runs. Compare it with the map sketch in Routes & revenue.'
      });
    out = out
      .filter(function (x) {
        return x.title;
      })
      .sort(function (a, b) {
        return (a.f < 0 ? 1e9 : a.f) - (b.f < 0 ? 1e9 : b.f);
      });
    return out.slice(0, 8);
  }
  // Teaching moments: the decisions and events that shaped the game, each with why it mattered
  function teachCard(d, TM) {
    if (!learnLevel() || !TM.length) return '';
    return (
      '<section class="card wide"><h2>Teaching moments</h2><p class="sub">The decisions and events that shaped this game, each with why it mattered. <button class="lnk" id="tm-go">▶ step through them in the Replay</button></p><ul class="wo">' +
      TM.map(function (x) {
        return (
          '<li><b>' +
          x.icon +
          ' ' +
          esc(x.title) +
          '</b>' +
          (d.replay && x.f >= 0 ? ' <button class="lnk km-rp" data-f="' + x.f + '">▶ replay</button>' : '') +
          '<br><span style="color:var(--text-secondary)">' +
          esc(x.why) +
          '</span></li>'
        );
      }).join('') +
      '</ul></section>'
    );
  }
  // the caption under the replay that explains the teaching moment of that round
  function capHtml(d, k) {
    var TM = ST.tm || [];
    if (!learnLevel() || !TM.length) return '';
    var at = TM.filter(function (x) {
        return x.f === k;
      }),
      prev = TM.filter(function (x) {
        return x.f >= 0 && x.f < k;
      }).length,
      next = TM.filter(function (x) {
        return x.f > k;
      }).length;
    return (
      '<div class="rpcap"><span class="rcb"><button class="lnk" id="rp-cm-p"' +
      (prev ? '' : ' disabled') +
      '>◀ moment</button> <button class="lnk" id="rp-cm-n"' +
      (next ? '' : ' disabled') +
      '>moment ▶</button></span>' +
      (at.length
        ? at
            .map(function (x) {
              return '<b>' + x.icon + ' ' + esc(x.title) + '</b><br>' + esc(x.why);
            })
            .join('<br><br>')
        : '<span style="color:var(--text-muted)">🎓 Teaching moments: step to the next one with “moment ▶”.</span>') +
      '</div>'
    );
  }
  // Learning report: one player's game, read gently, with a tip per point
  function learnReport(d, who) {
    var AN = d.analysis || {},
      m = d.money,
      items = [],
      tk = {};
    (d.ticker || []).forEach(function (t) {
      tk[t.name] = t;
    });
    var ranked = d.players.slice().sort(function (a, b) {
        return b.value - a.value;
      }),
      me = ranked.filter(function (p) {
        return p.name === who;
      })[0];
    if (!me) return '';
    var rk = ranked.indexOf(me) + 1,
      gap = ranked[0].value - me.value;
    items.push([
      '🏁',
      (d.finished ? 'Finished ' : 'Now ') +
        rk +
        ' of ' +
        ranked.length +
        ' with ' +
        m(me.value) +
        (rk > 1
          ? ', ' + m(gap) + ' behind ' + ranked[0].name
          : ', ahead by ' + m(me.value - (ranked[1] ? ranked[1].value : 0))) +
        '.',
      rk > 1
        ? 'Player value over time shows the rounds where the gap opened.'
        : 'Look at the Teaching moments to see what made the difference.'
    ]);
    var mo = (AN.money || []).filter(function (x) {
      return x.name === who;
    })[0];
    if (mo) {
      var tot = mo.div + mo.priv + mo.sales || 1;
      items.push([
        '💰',
        'Income: ' +
          Math.round((mo.div / tot) * 100) +
          '% dividends, ' +
          Math.round((mo.sales / tot) * 100) +
          '% share sales, ' +
          Math.round((mo.priv / tot) * 100) +
          '% private companies.',
        mo.div / tot < 0.6
          ? 'Most winning games run on dividends: owning shares of companies that pay out well, round after round.'
          : 'Dividends carried you; the next step is being in the best payers early.'
      ]);
    }
    var wh = (AN.withholds || []).filter(function (x) {
      return x.pres === who;
    });
    if (wh.length)
      items.push([
        '🛑',
        'As president you withheld ' +
          wh.length +
          ' time' +
          (wh.length === 1 ? '' : 's') +
          ', keeping ' +
          m(
            wh.reduce(function (a, x) {
              return a + x.rev;
            }, 0)
          ) +
          '.',
        'Withholding is right when the money buys a train you could not otherwise afford; check Decisions review → Hindsight for what it cost you.'
      ]);
    else
      items.push([
        '✅',
        'As president you never withheld.',
        'Paying out keeps the share price climbing; just make sure each company still has money for its next train.'
      ]);
    var tb = (AN.trains || []).filter(function (x) {
      return x.pres === who;
    });
    if (tb.length)
      items.push([
        '🚂',
        'You bought ' +
          tb.length +
          ' train' +
          (tb.length === 1 ? '' : 's') +
          ' as president, for ' +
          m(
            tb.reduce(function (a, x) {
              return a + x.price;
            }, 0)
          ) +
          '.',
        "Buying the first train of a new type at the right moment can rust your rivals' trains; see Train history → Timing."
      ]);
    var sales = (AN.sales || []).filter(function (x) {
      return x.who === who;
    });
    if (sales.length) {
      var diff = sales.reduce(function (a, x) {
        var t = tk[x.corp];
        return a + (t && t.price ? (t.price - x.per) * x.n : 0);
      }, 0);
      items.push([
        '💸',
        'You sold ' +
          sales.reduce(function (a, x) {
            return a + x.n;
          }, 0) +
          ' shares; at ' +
          (d.finished ? 'the end' : "today's prices") +
          ' they would be worth ' +
          m(Math.abs(diff)) +
          (diff > 0 ? ' more' : ' less') +
          '.',
        diff > 0
          ? 'Selling too early is common; selling right after a company pays out keeps more of the dividend.'
          : 'Good timing: you sold before prices fell.'
      ]);
    }
    var cl = me.certLimit;
    if (cl && me.certs >= cl)
      items.push([
        '📜',
        'You ended at the certificate limit (' + me.certs + '/' + cl + ').',
        'At the limit, every new buy needs a sale first; prefer fewer, better certificates near the end.'
      ]);
    var pc = (AN.presChanges || []).filter(function (x) {
      return x.to === who && x.from;
    });
    if (pc.length)
      items.push([
        '🎩',
        'You took over ' +
          pc.length +
          ' presidenc' +
          (pc.length === 1 ? 'y' : 'ies') +
          ' (' +
          pc
            .map(function (x) {
              return x.corp;
            })
            .join(', ') +
          ').',
        'Check whether each came with train money; a presidency can be a gift or a burden.'
      ]);
    return (
      '<ul class="wo">' +
      items
        .map(function (it) {
          return (
            '<li><b>' +
            it[0] +
            ' ' +
            esc(it[1]) +
            '</b><br><span style="color:var(--text-secondary)">Tip: ' +
            esc(it[2]) +
            '</span></li>'
          );
        })
        .join('') +
      '</ul>'
    );
  }
  // Learning report: how the game went for one player, with a tip for each point
  function reportCard(d, me) {
    if (!learnLevel() || !d.analysis) return '';
    var who =
      ST.lrWho &&
      d.players.some(function (p) {
        return p.name === ST.lrWho;
      })
        ? ST.lrWho
        : me ||
          d.players.slice().sort(function (a, b) {
            return b.value - a.value;
          })[0].name;
    return (
      '<section class="card wide"><h2>Learning report</h2><p class="sub">' +
      (d.finished ? 'How the game went' : 'How the game is going so far') +
      ' for one player, gently, with a tip for each point. <select id="lr-who">' +
      d.players
        .map(function (p) {
          return '<option' + (p.name === who ? ' selected' : '') + '>' + esc(p.name) + '</option>';
        })
        .join('') +
      '</select></p>' +
      learnReport(d, who) +
      '</section>'
    );
  }
  // First-open tour of the most important cards
  var TOUR = [
    [
      '#jump',
      "The scoreboard: every player's value and how much it changed last round. The buttons jump to each section (keys 1–9)."
    ],
    [
      'section[data-key="now"]',
      'Now: who is to act, the order of the round, the train rush and how close the game is to ending.'
    ],
    ['section[data-key="result"]', 'Result: the standings, badges and a short report of the game.'],
    [
      'section[data-key="your-turn-explained"]',
      'Your turn, explained: what the rules allow right now, the steps of the turn, and what the next train changes.'
    ],
    [
      'section[data-key="watch-outs"]',
      'Watch-outs: what is easy to miss right now. Pick your name under I am in the ⋯ menu to get personal ones.'
    ],
    [
      'section[data-key="teaching-moments"]',
      'Teaching moments: the decisions that shaped the game, with why they mattered.'
    ],
    [
      'section[data-key="stock-market"]',
      'The stock market: every company on its square. Hover or tap a square to see what it means.'
    ],
    [
      'section[data-key="loans-shorts-and-takeovers"]',
      'Loans, shorts and takeovers (1817 family): debt, how close each company is to the danger zones, open shorts and every takeover so far.'
    ],
    [
      'section[data-key="trains-phases-bank"]',
      'Trains, phases & Bank: which train comes next and what it rusts. The train rush drives the whole game.'
    ],
    [
      '#mn',
      'The ⋯ menu: Learning level, 📖 Glossary (G), 📘 Learn this title (L), privacy, colours and more. Press ? for all keys.'
    ]
  ];
  // the guided tour of the window, one step at a time
  function runTour(w, step) {
    var doc = w.document,
      old = doc.getElementById('tour');
    if (old) old.remove();
    Array.prototype.forEach.call(doc.querySelectorAll('.tourhl'), function (e) {
      e.classList.remove('tourhl');
    });
    var steps = TOUR.filter(function (t) {
      return !!doc.querySelector(t[0]);
    });
    if (step == null || step >= steps.length || step < 0) {
      lsSet('xxStats.tourDone', '1');
      return;
    }
    var el = doc.querySelector(steps[step][0]);
    var gp = el.closest && el.closest('.grp.gcol');
    if (gp) {
      var gh = gp.querySelector('.gh');
      if (gh) gh.click();
      el = doc.querySelector(steps[step][0]);
    }
    if (el.classList.contains('collapsed')) {
      var tg = el.querySelector('.tg');
      if (tg) tg.click();
      el = doc.querySelector(steps[step][0]);
    }
    el.classList.add('tourhl');
    try {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } catch (e) {}
    var o = doc.createElement('div');
    o.id = 'tour';
    o.innerHTML =
      '<div><b>🧭 ' +
      (step + 1) +
      ' / ' +
      steps.length +
      '</b><p>' +
      esc(steps[step][1]) +
      '</p><div class="tb"><button class="ib" data-t="end">end the tour</button><span class="grow"></span>' +
      (step ? '<button class="ib" data-t="back">back</button>' : '') +
      '<button class="ib on" data-t="next">' +
      (step === steps.length - 1 ? 'done' : 'next') +
      '</button></div></div>';
    o.onclick = function (ev) {
      var t = ev.target.getAttribute && ev.target.getAttribute('data-t');
      if (t === 'end') runTour(w, -1);
      if (t === 'back') runTour(w, step - 1);
      if (t === 'next') runTour(w, step + 1);
    };
    doc.body.appendChild(o);
  }

  // ---------- Learning mode: why did that happen, why this route, stations explained ----------------------
  // Explains one log line in plain words; null when there is nothing useful to add
  function whyLine(d, msg) {
    var oneD = d.grid && d.grid.cells.length === 1,
      x;
    msg = String(msg)
      .replace(/\s*↗\s*$/, '')
      .trim()
      .replace(
        /^(Start|(?:Auction|Draft|Merger|Acquisition|Stock|Operating|Investment|Exchange)(?: Round)?(?: [\d.]+)?(?: \(of \d+\))?|(SR|OR|AR|MR) [\d.]+)\s+/,
        ''
      );
    if ((x = /share price moves (right|left|up|down) from (\S+) to (\S+)(?: \((\d+) steps?\))?/.exec(msg))) {
      var dir = x[1],
        why = {
          right: 'it paid out (a bigger payout can move it more than one step)',
          left: oneD ? 'it withheld, or shares were sold' : 'it withheld (or paid out too little)',
          down: 'shares were sold into the bank pool: each sale pushes the price down',
          up: 'all its shares were held by players at the end of the stock round (sold out), which pushes the price up'
        }[dir];
      return (
        'The share price moved ' +
        dir +
        (x[4] ? ' ' + x[4] + ' steps' : '') +
        ' because ' +
        why +
        ". The exact moves are this title's rules; tap a square in the Stock market card to see them."
      );
    }
    if ((x = /^(.+?) pays out (\S+) = (\S+) per share/.exec(msg)))
      return (
        x[1] +
        ' gave its run revenue (' +
        x[2] +
        ') to the shareholders: ' +
        x[3] +
        ' for each share they hold. Shares in the bank pool pay the bank' +
        (d.primer && d.primer.capitalization === 'incremental'
          ? ', and in this title shares the company still owns pay the company'
          : '') +
        '. Paying out usually moves the price up.'
      );
    if ((x = /^(.+?) withholds (\S+)/.exec(msg)))
      return (
        x[1] +
        ' kept its revenue (' +
        x[2] +
        ') in its own treasury, usually to save for a train. The shareholders get nothing this round and the price usually drops.'
      );
    if ((x = /^(.+?) runs an? (\S+) train for (\S+): (.+)$/.exec(msg)))
      return (
        'The ' +
        x[2] +
        ' train visited ' +
        x[4].split('-').length +
        ' places and earned ' +
        x[3] +
        ": the sum of the stops' values, plus any bonuses. In Routes & revenue, press “why?” next to a run for the stop-by-stop sum."
      );
    if ((x = /^(.+?) buys an? (\S+) train for (\S+) from (.+)$/.exec(msg))) {
      var tg = (d.trainGroups || []).filter(function (g) {
        return g.rustsOn === x[2] || g.obsoleteOn === x[2];
      });
      return (
        x[1] +
        ' bought a ' +
        x[2] +
        ' train' +
        (/depot|bank/i.test(x[4]) ? ' from the bank' : ' from ' + x[4]) +
        ' for ' +
        x[3] +
        '.' +
        (tg.length
          ? ' The first ' +
            x[2] +
            ' of the game ' +
            tg
              .map(function (g) {
                return g.rustsOn === x[2]
                  ? 'rusts the ' + g.sym + ' trains'
                  : 'makes the ' + g.sym + ' trains obsolete';
              })
              .join(' and ') +
            '.'
          : '') +
        ' Buying the first train of a new type can also start a new phase.'
      );
    }
    if ((x = /^(.+?) sells (?:an? )?(\d+%? )?shares?(?: of)? (\S+) and receives (\S+)/.exec(msg)))
      return (
        x[1] +
        ' sold ' +
        (x[2] || '').trim() +
        ' of ' +
        x[3] +
        ' into the bank pool for ' +
        x[4] +
        '. The money comes from the bank, not the company, and the price usually drops. Selling can also pass the presidency to another player.'
      );
    if ((x = /^(.+?) buys an? (\d+)% share of (\S+) from the (\S+) for (\S+)/.exec(msg)))
      return (
        x[1] +
        ' bought ' +
        x[2] +
        '% of ' +
        x[3] +
        ' from the ' +
        x[4] +
        ' for ' +
        x[5] +
        '. ' +
        (/market|pool/i.test(x[4])
          ? 'Money for bank-pool shares goes to the bank.'
          : 'Money for shares bought from the company ' +
            (d.primer && d.primer.capitalization === 'incremental'
              ? 'goes to the company now (incremental capitalization).'
              : 'is paid to the company when it floats, depending on the title.'))
      );
    if ((x = /^(.+?) pars (\S+) at (\S+)/.exec(msg)))
      return (
        x[1] +
        ' started ' +
        x[2] +
        ' at a par price of ' +
        x[3] +
        ", buying the president's certificate. The par price sets where the share price starts."
      );
    if ((x = /^(.+?) becomes the president of (\S+)/.exec(msg)))
      return (
        x[1] +
        ' now holds the most shares of ' +
        x[2] +
        " and takes over the president's certificate: from now on they make its decisions."
      );
    if ((x = /^(\S+) floats/.exec(msg)))
      return (
        x[1] +
        ' has sold enough shares to float: it gets its money' +
        (d.primer && d.primer.capitalization === 'full' ? ' (10 times its par price)' : '') +
        ' and will operate in the next operating round.'
      );
    if ((x = /places a token on (\S+)/.exec(msg)))
      return (
        'A station on ' +
        x[1] +
        ". Routes must start from one of the company's own stations, and a city whose slots are all taken blocks the companies without one there."
      );
    if ((x = /lays tile #(\S+) with rotation \d+ on (\S+)/.exec(msg)))
      return (
        'Tile ' +
        x[1] +
        ' was laid on ' +
        x[2] +
        '. New track extends where routes can go; an upgrade (to green, brown, grey) usually raises the value of the cities on it.'
      );
    if (/ collects \S+ from /.test(msg))
      return 'Income from a private company, paid by the bank every operating round until the private closes.';
    if (/^-- Phase (\S+)/.test(msg) || /Phase (\S+) begins/i.test(msg))
      return 'A new phase began because the first train of a new type was bought. It can allow new tile colours, change the train limit and the number of operating rounds, and close private companies.';
    if (/rust/i.test(msg))
      return 'Trains rust when the first train of a later type is bought: they are removed at once. A company left without a train must buy one.';
    if (/obsolete/i.test(msg))
      return "Obsolete trains are on their way out: under this title's rules they run one last time (or until a later point) and are then removed.";
    if (/has priority deal/.test(msg))
      return 'Priority deal: this player acts first in the stock round. It usually goes to the player after the last one who acted in the previous stock round.';
    if (/ passes\b/.test(msg))
      return "Passing ends this player's turn. In a stock round, when everyone passes in a row, the round ends.";
    if (/closes/i.test(msg))
      return 'A private company closes when the phase or its own rules say so (or when its power is used); a company closes when its price falls into the closing zone or by a title rule.';
    if (/^-- (Operating|Stock) Round/.test(msg))
      return /Operating/.test(msg)
        ? 'An operating round begins: companies take their turns, highest share price first in most titles.'
        : 'A stock round begins: players buy and sell shares, starting with the priority deal.';
    if ((x = /^(.+?) operates (\S+)/.exec(msg)))
      return (
        x[2] +
        "'s turn in this operating round, run by its president " +
        x[1] +
        ': lay track, place a station, run trains, pay out or withhold, buy trains.'
      );
    if ((x = /^(.+?) bids (\S+) for (.+)$/.exec(msg)))
      return (
        x[1] +
        ' bid ' +
        x[2] +
        ' for ' +
        x[3] +
        ' in an auction. The highest bid when everyone else has passed wins, and the money usually goes to the bank.'
      );
    if (
      (x = /^(.+?) wins the auction for (.+?) with a bid of (\S+)/.exec(msg)) ||
      (x = /^(.+?) wins (.+?) for (\S+)/.exec(msg))
    )
      return (
        x[1] +
        ' won ' +
        x[2] +
        ' for ' +
        x[3] +
        '. A private company pays its owner income every operating round and often has a special power.'
      );
    if (/takes? (a|\d+) loans?/i.test(msg))
      return 'A loan gives the company cash now; it pays interest every operating round and too many loans can hurt its share price or force it to close.';
    if (/repays? .*loan|pays off .*loan/i.test(msg))
      return 'Repaying a loan stops the interest payments and usually helps the share price.';
    if (/merges?|merged/i.test(msg))
      return 'Two companies combine into one: shares are exchanged and the assets (cash, trains, stations) go to the company that remains.';
    if (/nationali[sz]/i.test(msg))
      return "The company was taken over by the national railway: its shares are exchanged or paid out under this title's rules.";
    if (/exchanges? .* for /i.test(msg))
      return "An exchange: a private company or minor was swapped for a share, under this title's rules.";
    if (/ is short /i.test(msg) || /shorts? /i.test(msg))
      return 'A short: the player sells a share they do not own. They profit if the price falls, but must pay the dividends while the short is open.';
    if (/skips /.test(msg)) return 'This step was skipped: the company had nothing it could, or wanted to, do here.';
    return null;
  }
  // Why this route: stop by stop, using the values on the board now
  function routeWhy(d, stops, revTxt, train) {
    var byId = {};
    (d.hexMap ? d.hexMap.hexes : []).forEach(function (h) {
      byId[h.id] = h;
    });
    var parts = String(stops).split(' + '),
      path = parts[0],
      bonus = parts.slice(1),
      sum = 0,
      rows = [],
      m = d.money,
      vals = [];
    path.split('-').forEach(function (raw) {
      var skip = /^\(.*\)$/.test(raw),
        id = raw.replace(/[()[\]]/g, '').trim(),
        h = byId[id];
      var st =
          h && h.st
            ? h.st.filter(function (x) {
                return x.v != null;
              })
            : [],
        v = st.length
          ? Math.max.apply(
              null,
              st.map(function (x) {
                return x.v;
              })
            )
          : null;
      var kind = st.length ? (st[0].k === 'off' ? 'off-board' : st[0].k) : 'stop';
      if (!skip && v != null) {
        sum += v;
        vals.push({ v: v, k: kind });
      }
      rows.push(
        '<tr><td>' +
          esc(id) +
          '</td><td style="text-align:left">' +
          esc(h && h.loc ? h.loc : '') +
          '</td><td>' +
          esc(kind) +
          '</td><td>' +
          (skip
            ? '<span style="color:var(--text-muted)">passed through, no revenue</span>'
            : v != null
              ? esc(m(v))
              : '?') +
          '</td></tr>'
      );
    });
    var rev = numIn(revTxt),
      diff = rev - sum,
      best = '';
    var ns = (String(train).split(' ').pop().match(/\d+/g) || []).map(Number);
    if (diff < 0)
      ns.forEach(function (n) {
        if (best || vals.length <= n) return;
        var top = function (arr) {
          return arr
            .map(function (x) {
              return x.v;
            })
            .sort(function (a, b) {
              return b - a;
            })
            .slice(0, n)
            .reduce(function (a, b) {
              return a + b;
            }, 0);
        };
        var noTown = vals.filter(function (x) {
          return x.k !== 'town';
        });
        if (top(vals) === rev)
          best = 'This train counts only its ' + n + ' most valuable stops: those add up to exactly ' + m(rev) + '. ';
        else if (top(noTown) === rev)
          best =
            'This train ignores towns and counts only its ' +
            n +
            ' most valuable cities and off-boards: those add up to exactly ' +
            m(rev) +
            '. ';
      });
    return (
      '<b>Why ' +
      esc(train) +
      ' earned ' +
      esc(revTxt) +
      '</b><div class="tw"><table class="tight"><thead><tr><th>Hex</th><th style="text-align:left">Place</th><th>Kind</th><th>Value on the board now</th></tr></thead><tbody>' +
      rows.join('') +
      '<tr class="tot"><td colspan="3">Sum of the stops</td><td>' +
      esc(m(sum)) +
      '</td></tr>' +
      (bonus.length ? '<tr><td colspan="3">Bonuses: ' + esc(bonus.join(', ')) + '</td><td></td></tr>' : '') +
      '</tbody></table></div>' +
      '<p>' +
      (best
        ? esc(best)
        : diff === 0
          ? 'The stops add up exactly to the revenue.'
          : diff > 0
            ? 'The other ' +
              esc(m(diff)) +
              ' come from ' +
              (bonus.length ? 'the bonuses (' + esc(bonus.join(', ')) + ')' : 'bonuses') +
              ' or from values that changed since (off-boards often grow with the phase).'
            : 'The stops add up to more than the revenue. Either this train type counts only some of its stops (express, freight and similar trains have their own counting rules in this title), or board values have risen since it ran.') +
      ' A stop in parentheses was passed through without counting; one in [brackets] is uncertain. Each train may visit up to its number of stops, and two trains of one company may not share track.</p>'
    );
  }
  // Stations explained: for each company, where its stations are and which full cities block it
  function stationsCard(d) {
    if (!learnLevel() || !d.hexMap) return '';
    var H = d.hexMap.hexes,
      open = d.corps.filter(function (c) {
        return !c.closed && c.price != null;
      });
    var full = [],
      freeN = 0;
    H.forEach(function (h) {
      var all = [];
      (h.st || []).forEach(function (ct) {
        if (ct.k === 'city') all = all.concat(ct.tk);
      });
      (h.st || []).forEach(function (ct) {
        if (ct.k !== 'city' || !ct.slots) return;
        if (ct.tk.length >= ct.slots) full.push({ id: h.id, loc: h.loc, tk: ct.tk, hexTk: all });
        else freeN++;
      });
    });
    var col = {};
    d.corps.forEach(function (c) {
      col[c.name] = c.color;
    });
    var rows = open.map(function (c) {
      var mine = [];
      H.forEach(function (h) {
        (h.st || []).forEach(function (ct) {
          if (ct.k === 'city' && ct.tk.indexOf(c.name) >= 0) mine.push(h.loc ? h.loc + ' (' + h.id + ')' : h.id);
        });
      });
      var seen = {},
        blocks = full.filter(function (f) {
          if (f.hexTk.indexOf(c.name) >= 0 || seen[f.id]) return false;
          seen[f.id] = 1;
          return true;
        });
      return (
        '<li>' +
        sqw(col[c.name]) +
        '<b>' +
        esc(c.name) +
        '</b>: ' +
        (mine.length ? 'stations in ' + esc(mine.join(', ')) : 'no stations yet') +
        (c.tokensTotal ? ' · ' + c.tokensLeft + ' of ' + c.tokensTotal + ' still to place' : '') +
        (blocks.length
          ? '<br><span style="color:var(--text-secondary)">Cannot run through (full of other companies\' stations): ' +
            blocks
              .map(function (f) {
                return esc((f.loc || f.id) + ' (' + f.tk.join(', ') + ')');
              })
              .join('; ') +
            '</span>'
          : '') +
        '</li>'
      );
    });
    return (
      '<section class="card wide"><h2>Stations explained</h2><p class="sub">Routes must start from a company\'s own station, and a city whose slots are all taken can only be run through by the companies holding them (in most titles a route may still end there). ' +
      full.length +
      ' cities are full; ' +
      freeN +
      ' city spaces still have room.</p><ul class="wo">' +
      rows.join('') +
      '</ul></section>'
    );
  }
  // cache for analyses that only change when a new move arrives (the window redraws on every click)
  function memo(d, name, fn) {
    var key = d.id + ':' + d.actions + ':' + (privacyOn() ? 1 : 0) + ':' + (d.tt ? d.tt.idx : '');
    if (!ST.memo || ST.memo.key !== key) ST.memo = { key: key, v: {} };
    if (!(name in ST.memo.v)) ST.memo.v[name] = fn();
    return ST.memo.v[name];
  }
  // ---------- More pictures of the game: rank bump chart, train flows, money flow, score race, poster ----------
  function shortRound(lbl) {
    return String(lbl || '')
      .replace(/^Operating Round ([\d.]+).*/, 'OR $1')
      .replace(/^Stock Round (\d+).*/, 'SR $1');
  }
  // small helpers: a money text as a number, and each company's colour
  function moneyNum(t) {
    return numIn(t);
  }
  function corpCol(d) {
    var c = {};
    d.corps.forEach(function (x) {
      c[x.name] = x.color;
    });
    (d.ticker || []).forEach(function (x) {
      if (!c[x.name]) c[x.name] = x.color;
    });
    (d.minors || []).forEach(function (x) {
      if (!c[x.name]) c[x.name] = x.color;
    });
    return c;
  }
  // who was president of each company in each round, from the ownership history
  function presLine(d, cn) {
    var O = d.analysis && d.analysis.own,
      oc = O && O.corps[cn];
    if (!oc) return null;
    var cur = null;
    return O.labels.map(function (l, i) {
      var best = null,
        bv = 0;
      Object.keys(oc).forEach(function (p) {
        var v = oc[p][i] || 0;
        if (v > bv || (v === bv && v > 0 && p === cur)) {
          bv = v;
          best = p;
        }
      });
      if (bv > 0 && (cur == null || (oc[cur] && (oc[cur][i] || 0) < bv))) cur = best;
      else if (bv === 0) cur = null;
      return cur;
    });
  }
  // 12 Company timeline: each company's life, coloured by its president, with runs and train buys
  function timelineCard(d, dark, pal) {
    var O = d.analysis && d.analysis.own;
    if (!O || !O.labels.length) return '';
    var L = O.labels,
      col = corpCol(d),
      pcol = {};
    d.players.forEach(function (p) {
      pcol[p.name] = pal[p.idx % pal.length];
    });
    var cByN = {};
    d.corps.forEach(function (c) {
      cByN[c.name] = c;
    });
    (d.ticker || []).forEach(function (t) {
      if (!cByN[t.name]) cByN[t.name] = { name: t.name, color: t.color, closed: t.closed, into: t.into, oh: [] };
    });
    var corps = Object.keys(O.corps).map(function (n) {
        return cByN[n] || { name: n, oh: [] };
      }),
      rowH = 28,
      left = 70,
      W = 1000,
      cw = (W - left - 8) / L.length,
      H = corps.length * rowH + 34;
    var buys = {};
    ((d.analysis && d.analysis.trains) || []).forEach(function (t) {
      var k = t.buyer + '|' + shortRound(t.round);
      (buys[k] = buys[k] || []).push(t.train);
    });
    var s = [
      '<svg class="tl" viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Company timeline">'
    ];
    L.forEach(function (l, i) {
      if (/^SR/.test(l) || i === 0)
        s.push(
          '<rect x="' +
            (left + i * cw).toFixed(1) +
            '" y="0" width="' +
            cw.toFixed(1) +
            '" height="' +
            (H - 20) +
            '" fill="' +
            (dark ? 'rgba(255,255,255,.035)' : 'rgba(0,0,0,.035)') +
            '"/>'
        );
    });
    L.forEach(function (l, i) {
      if (i % Math.ceil(L.length / 12) === 0)
        s.push(
          '<text x="' +
            (left + i * cw + cw / 2).toFixed(1) +
            '" y="' +
            (H - 6) +
            '" text-anchor="middle" class="tlx">' +
            esc(l) +
            '</text>'
        );
    });
    corps.forEach(function (c, r) {
      var y = r * rowH + 6,
        pl = presLine(d, c.name),
        ohBy = {};
      (c.oh || []).forEach(function (o) {
        ohBy[o.label] = o;
      });
      s.push(
        '<text x="' +
          (left - 8) +
          '" y="' +
          (y + 13) +
          '" text-anchor="end" class="tln" data-corp="' +
          esc(c.name) +
          '">' +
          esc(c.name) +
          '</text>'
      );
      L.forEach(function (l, i) {
        var p = pl[i];
        if (!p) return;
        var x = left + i * cw;
        s.push(
          '<rect x="' +
            (x + 0.5).toFixed(1) +
            '" y="' +
            y +
            '" width="' +
            Math.max(1, cw - 1).toFixed(1) +
            '" height="16" rx="2" fill="' +
            (pcol[p] || '#888') +
            '" opacity=".78"><title>' +
            esc(c.name + ' · ' + l + ' · president ' + p) +
            '</title></rect>'
        );
        var o = ohBy[l];
        if (o)
          s.push(
            '<circle cx="' +
              (x + cw / 2).toFixed(1) +
              '" cy="' +
              (y + 8) +
              '" r="3.6" fill="' +
              (o.kind === 'withhold' || o.kind === 'none' ? 'none' : '#fff') +
              '" stroke="' +
              (o.kind === 'withhold' || o.kind === 'none' ? '#fff' : '#000') +
              '" stroke-width="' +
              (o.kind === 'withhold' || o.kind === 'none' ? 1.6 : 0.8) +
              '"><title>' +
              esc(
                c.name +
                  ' ' +
                  l +
                  ': ' +
                  (o.kind === 'withhold' ? 'withheld ' : o.kind === 'half' ? 'paid half of ' : 'paid out ') +
                  d.money(o.revenue)
              ) +
              '</title></circle>'
          );
        var b = buys[c.name + '|' + l];
        if (b)
          s.push(
            '<path d="M' +
              (x + cw / 2 - 4).toFixed(1) +
              ' ' +
              (y + 22) +
              'l4 -6l4 6z" fill="' +
              displayColor(col[c.name] || '#888', dark) +
              '"><title>' +
              esc(c.name + ' bought ' + b.join(', ') + ' in ' + l) +
              '</title></path>'
          );
      });
      var lastI = -1;
      pl.forEach(function (p, i) {
        if (p) lastI = i;
      });
      if ((c.closed || c.into) && lastI >= 0 && lastI < L.length - 1)
        s.push(
          '<text x="' +
            (left + (lastI + 1) * cw + 4).toFixed(1) +
            '" y="' +
            (y + 13) +
            '" class="tlx">' +
            esc(c.into ? '→ ' + c.into : 'closed') +
            '</text>'
        );
    });
    s.push('</svg>');
    return (
      '<section class="card wide"><h2>Company timeline</h2><p class="sub">Each company\'s life from start to now. The bar has the colour of its president at the time; a white dot means it paid out, a ring that it withheld, ▲ that it bought a train. Shaded columns are stock rounds.</p>' +
      '<p class="sub">' +
      d.players
        .map(function (p) {
          return (
            '<span style="white-space:nowrap"><i class="sw" style="background:' +
            pal[p.idx % pal.length] +
            '"></i>' +
            esc(p.name) +
            '</span>'
          );
        })
        .join(' &nbsp;') +
      '</p>' +
      s.join('') +
      '</section>'
    );
  }
  // 13 Market heat map: where on the stock market the companies spent their time
  function heatCard(d, dark, m) {
    var G = d.grid,
      hist = d.gridHist || [];
    if (!G || !hist.length) return '';
    var cnt = {},
      who = {},
      mx = 0;
    hist.forEach(function (h) {
      Object.keys(h.pos).forEach(function (cn) {
        var k = h.pos[cn][0] + ',' + h.pos[cn][1];
        cnt[k] = (cnt[k] || 0) + 1;
        (who[k] = who[k] || {})[cn] = (who[k][cn] || 0) + 1;
        mx = Math.max(mx, cnt[k]);
      });
    });
    var oneD = G.cells.length === 1,
      gcols = G.cols;
    if (oneD) {
      var gr = Math.ceil(G.cols / 16);
      gcols = Math.ceil(G.cols / gr);
    }
    var h = ['<div class="hmk" style="--cols:' + gcols + '">'],
      top = [];
    G.cells.forEach(function (row, ri) {
      for (var ci = 0; ci < G.cols; ci++) {
        var c = row[ci];
        if (!c) {
          h.push('<div class="hc empty"></div>');
          continue;
        }
        var k = ri + ',' + ci,
          n = cnt[k] || 0,
          pct = n ? Math.round(18 + (72 * n) / mx) : 0;
        var tip =
          m(c.p) +
          ': ' +
          (n
            ? n +
              ' company-round' +
              (n === 1 ? '' : 's') +
              ' (' +
              Object.keys(who[k])
                .map(function (cn) {
                  return cn + ' ' + who[k][cn];
                })
                .join(', ') +
              ')'
            : 'never used');
        if (n) top.push({ p: c.p, n: n });
        h.push(
          '<div class="hc" title="' +
            esc(tip) +
            '" style="background:' +
            (n ? 'color-mix(in srgb,#eb6834 ' + pct + '%,var(--surface-1))' : 'var(--surface-1)') +
            '"><span class="mp">' +
            esc(m(c.p)) +
            '</span>' +
            (n ? '<b>' + n + '</b>' : '') +
            '</div>'
        );
      }
    });
    h.push('</div>');
    top.sort(function (a, b) {
      return b.n - a.n;
    });
    return (
      '<section class="card wide"><h2>Market heat map</h2><p class="sub">How often a company stood on each square at the end of a round: the darker, the more often. Hover a square for which companies.' +
      (top.length ? ' Busiest price: <b>' + esc(m(top[0].p)) + '</b> (' + top[0].n + ' times).' : '') +
      '</p>' +
      h.join('') +
      '</section>'
    );
  }
  // 28 Market flight paths: each company's path across the stock market
  function flightCard(d, dark, m) {
    var G = d.grid,
      hist = d.gridHist || [];
    if (!G || hist.length < 2) return '';
    var col = corpCol(d),
      names = [];
    hist.forEach(function (h) {
      Object.keys(h.pos).forEach(function (cn) {
        if (names.indexOf(cn) < 0) names.push(cn);
      });
    });
    var oneD = G.cells.length === 1,
      s = [],
      W,
      H,
      pt;
    if (oneD) {
      var used = [];
      hist.forEach(function (h) {
        Object.keys(h.pos).forEach(function (cn) {
          used.push(h.pos[cn][1]);
        });
      });
      var c0 = Math.max(0, Math.min.apply(null, used) - 1),
        c1 = Math.min(G.cols - 1, Math.max.apply(null, used) + 1),
        cw = 900 / (c1 - c0 + 1),
        rh = Math.max(16, Math.min(26, 420 / hist.length));
      W = 1000;
      H = hist.length * rh + 40;
      pt = function (p, i, j) {
        return [80 + (p[1] - c0) * cw + cw / 2 + (j - names.length / 2) * 1.2, 14 + i * rh];
      };
      for (var cc = c0; cc <= c1; cc++) {
        var cl = G.cells[0][cc];
        if (!cl) continue;
        s.push(
          '<line x1="' +
            (80 + (cc - c0) * cw + cw / 2).toFixed(1) +
            '" x2="' +
            (80 + (cc - c0) * cw + cw / 2).toFixed(1) +
            '" y1="6" y2="' +
            (H - 26) +
            '" stroke="var(--grid)" stroke-width=".6"/>'
        );
        if ((cc - c0) % 2 === 0)
          s.push(
            '<text class="tlx" text-anchor="middle" x="' +
              (80 + (cc - c0) * cw + cw / 2).toFixed(1) +
              '" y="' +
              (H - 8) +
              '">' +
              esc(m(cl.p)) +
              '</text>'
          );
      }
      hist.forEach(function (h, i) {
        if (i % Math.ceil(hist.length / 14) === 0)
          s.push('<text class="tlx" x="70" text-anchor="end" y="' + (18 + i * rh) + '">' + esc(h.label) + '</text>');
      });
    } else {
      var cwx = 34,
        rhx = 26;
      W = G.cols * cwx + 20;
      H = G.cells.length * rhx + 20;
      G.cells.forEach(function (row, ri) {
        row.forEach(function (c, ci) {
          if (!c) return;
          var zi = c.t.length ? zoneInfo(c.t[0], G.zones) : null;
          s.push(
            '<rect x="' +
              (10 + ci * cwx) +
              '" y="' +
              (10 + ri * rhx) +
              '" width="' +
              (cwx - 2) +
              '" height="' +
              (rhx - 2) +
              '" rx="3" fill="' +
              (zi ? zi[0] : 'var(--surface-1)') +
              '" fill-opacity="' +
              (zi ? 0.25 : 1) +
              '" stroke="var(--grid)"/><text class="tlx" x="' +
              (10 + ci * cwx + cwx / 2 - 1) +
              '" y="' +
              (10 + ri * rhx + rhx / 2 + 3) +
              '" text-anchor="middle" opacity=".55">' +
              esc(String(c.p)) +
              '</text>'
          );
        });
      });
      pt = function (p, i, j) {
        return [
          10 + p[1] * cwx + cwx / 2 - 1 + ((j % 4) - 1.5) * 3,
          10 + p[0] * rhx + rhx / 2 - 1 + ((Math.floor(j / 4) % 3) - 1) * 3
        ];
      };
    }
    names.forEach(function (cn, j) {
      var pts = [],
        last = null;
      hist.forEach(function (h, i) {
        var p = h.pos[cn];
        if (!p) return;
        var q = pt(p, i, j);
        if (!oneD && last && last[0] === q[0] && last[1] === q[1]) return;
        pts.push(q);
        last = q;
      });
      if (!pts.length) return;
      var c2 = displayColor(col[cn] || '#888', dark),
        dpath = pts
          .map(function (q, k) {
            return (k ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1);
          })
          .join(' ');
      s.push(
        '<g class="fpg" data-fp="' +
          esc(cn) +
          '"><path d="' +
          dpath +
          '" fill="none" stroke="' +
          c2 +
          '" stroke-width="2.4" stroke-linejoin="round" opacity=".9"><title>' +
          esc(cn) +
          '</title></path><circle cx="' +
          pts[0][0].toFixed(1) +
          '" cy="' +
          pts[0][1].toFixed(1) +
          '" r="3.5" fill="' +
          c2 +
          '"/><circle cx="' +
          pts[pts.length - 1][0].toFixed(1) +
          '" cy="' +
          pts[pts.length - 1][1].toFixed(1) +
          '" r="5.5" fill="var(--surface-1)" stroke="' +
          c2 +
          '" stroke-width="2.4"/></g>'
      );
    });
    return (
      '<section class="card wide"><h2>Market flight paths</h2><p class="sub">' +
      (oneD
        ? "Each company's share price round by round, read from top to bottom: a line moving right is a rising price."
        : "Each company's path across the stock market from its par square (dot) to where it stands now (ring).") +
      ' Tap a company to show only its path.</p><p class="sub fpl">' +
      names
        .map(function (cn) {
          return '<button class="lnk fpb" data-fp="' + esc(cn) + '">' + sqw(col[cn] || '#888') + esc(cn) + '</button>';
        })
        .join(' ') +
      '</p><div class="fpw" style="overflow-x:auto"><svg class="fp" viewBox="0 0 ' +
      W +
      ' ' +
      H +
      '" width="100%" style="min-width:' +
      Math.min(W, 520) +
      'px">' +
      s.join('') +
      '</svg></div></section>'
    );
  }
  // 29 Rank bump chart: places round by round
  function bumpModel(d) {
    var V = d.valueHistory;
    if (!V || !V.labels || V.labels.length < 2) return null;
    var ranks = d.players.map(function () {
      return [];
    });
    V.labels.forEach(function (l, k) {
      var ord = d.players
        .map(function (p, i) {
          return { i: i, v: V.series[i][k] };
        })
        .filter(function (x) {
          return x.v != null;
        })
        .sort(function (a, b) {
          return b.v - a.v;
        });
      ord.forEach(function (x, r) {
        ranks[x.i][k] = r + 1;
      });
    });
    var changes = 0;
    ranks.forEach(function (r) {
      for (var k = 1; k < r.length; k++) if (r[k] !== r[k - 1]) changes++;
    });
    return { labels: V.labels, ranks: ranks, values: V.series, changes: changes };
  }
  // Rank bump chart: everyone's place after each round
  function bumpCard(d) {
    var b = bumpModel(d);
    if (!b) return '';
    var leaders = [];
    b.labels.forEach(function (l, k) {
      b.ranks.forEach(function (r, i) {
        if (r[k] === 1 && leaders.indexOf(d.players[i].name) < 0) leaders.push(d.players[i].name);
      });
    });
    return (
      '<section class="card wide"><h2>Rank bump chart</h2><p class="sub">Everyone\'s place after each round. ' +
      esc(leaders.length) +
      ' player' +
      (leaders.length === 1 ? ' has' : 's have') +
      ' led (' +
      esc(leaders.join(', ')) +
      '), and places changed ' +
      b.changes +
      ' times.</p><div class="chart" id="c-bump"></div></section>'
    );
  }
  // the rank bump chart drawn with the chart library
  function ecBump(w, el, d, pal, dark, m) {
    var b = bumpModel(d),
      C = ecInk(dark),
      ch = ecInit(w, el, Math.max(200, d.players.length * 44 + 60));
    ch.setOption({
      animationDuration: 450,
      textStyle: { fontFamily: 'inherit' },
      aria: { enabled: true },
      grid: { left: 30, right: 90, top: 20, bottom: 38 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        confine: true,
        formatter: function (ps) {
          var k = ps[0].dataIndex;
          return (
            '<div style="color:#898781">' +
            esc(b.labels[k]) +
            '</div>' +
            ps
              .slice()
              .sort(function (x, y) {
                return x.value - y.value;
              })
              .map(function (p) {
                return (
                  '<div>' +
                  p.value +
                  '. <b>' +
                  esc(p.seriesName) +
                  '</b> ' +
                  esc(m(b.values[p.seriesIndex][k])) +
                  '</div>'
                );
              })
              .join('')
          );
        }
      },
      xAxis: {
        type: 'category',
        data: b.labels,
        boundaryGap: false,
        axisTick: { show: false },
        axisLine: { lineStyle: { color: C.grid } },
        axisLabel: { color: C.mut, fontSize: 10.5, hideOverlap: true }
      },
      yAxis: {
        type: 'value',
        inverse: true,
        min: 1,
        max: d.players.length,
        interval: 1,
        axisLabel: {
          color: C.mut,
          formatter: function (v) {
            return v + '.';
          }
        },
        splitLine: { lineStyle: { color: C.grid } }
      },
      series: d.players.map(function (p, i) {
        var c = pal[p.idx % pal.length];
        return {
          name: p.name,
          type: 'line',
          data: b.ranks[i],
          smooth: 0.35,
          symbolSize: 7,
          clip: false,
          lineStyle: { width: 3.5, color: c },
          itemStyle: { color: c },
          endLabel: { show: true, formatter: '{a}', color: c, fontSize: 12, fontWeight: 600 },
          emphasis: { focus: 'series' }
        };
      })
    });
  }
  // 14 Train flows: which train types went to which companies, and where they are now
  function trainFlowModel(d) {
    return memo(d, 'trainFlowModel', function () {
      return trainFlowModel_(d);
    });
  }
  // Train flows: from train type to the company that bought it to what became of it
  function trainFlowModel_(d) {
    var T = (d.analysis && d.analysis.trains) || [];
    if (!T.length) return null;
    var nodes = {},
      links = {},
      add = function (a, b, v) {
        nodes[a] = 1;
        nodes[b] = 1;
        var k = a + '\u0001' + b;
        links[k] = (links[k] || 0) + v;
      };
    var bought = {},
      still = {};
    T.forEach(function (t) {
      add(t.train + ' train', t.buyer, 1);
      bought[t.buyer] = (bought[t.buyer] || 0) + 1;
    });
    d.corps.forEach(function (c) {
      still[c.name] = (c.trains || []).length;
    });
    Object.keys(bought).forEach(function (b) {
      var s2 = Math.min(still[b] || 0, bought[b]);
      if (s2) add(b, 'Still running', s2);
      if (bought[b] - s2) add(b, 'Gone', bought[b] - s2);
    });
    return {
      nodes: Object.keys(nodes).sort(function (a, b) {
        var r = function (n) {
          return / train$/.test(n) ? 0 : n === 'Still running' || n === 'Gone' ? 2 : 1;
        };
        return r(a) - r(b);
      }),
      links: Object.keys(links).map(function (k) {
        var ab = k.split('\u0001');
        return { source: ab[0], target: ab[1], value: links[k] };
      }),
      n: T.length
    };
  }
  function trainFlowCard(d) {
    var t = trainFlowModel(d);
    if (!t) return '';
    return (
      '<section class="card wide"><h2>Train flows</h2><p class="sub">All ' +
      t.n +
      ' train purchases: from the train type (left) to the company that bought it (middle) to what became of it (right): still running, or gone (rusted, removed or sold on). A train sold from one company to another counts once for each.</p><div class="chart" id="c-tflow"></div></section>'
    );
  }
  // 27 Money flow: where each player's income came from, read from the game log
  function moneyFlowModel(d) {
    return memo(d, 'moneyFlowModel', function () {
      return moneyFlowModel_(d);
    });
  }
  // Money flow: every dividend, private income and share sale, from its source to the player
  function moneyFlowModel_(d) {
    var GL = d.gameLog;
    if (!GL) return null;
    var pn = {};
    d.players.forEach(function (p) {
      pn[p.name] = 1;
    });
    var links = {},
      add = function (a, b, v) {
        if (!v) return;
        var k = a + '\u0001' + b;
        links[k] = (links[k] || 0) + v;
      },
      tot = 0;
    GL.rounds.forEach(function (r) {
      r.lines.forEach(function (ln) {
        var msg = ln.msg,
          x;
        if ((x = /^(.+?) (?:pays out|pays) .*?\(([^()]*\bto\b[^()]*)\)\s*$/.exec(msg)))
          x[2].split(', ').forEach(function (part) {
            var y = /^(.+?) to (.+)$/.exec(part);
            if (y && pn[y[2]]) {
              var v = Math.abs(moneyNum(y[1])) * (/^[^\d]*-/.test(y[1]) ? -1 : 1);
              if (v >= 0) add(x[1] + ' dividends', y[2], v);
              else add(y[2], 'Dividends paid on shorts', -v);
              tot += v;
            }
          });
        else if ((x = /^(.+?) collects (\S+) from (.+)$/.exec(msg)) && pn[x[1]]) {
          var v2 = moneyNum(x[2]);
          add('Private companies', x[1], v2);
          tot += v2;
        } else if ((x = /^(.+?) (?:sells|shorts) .*? (?:and receives|for) (\S+)\s*$/.exec(msg)) && pn[x[1]]) {
          var v3 = moneyNum(x[2]);
          add('Share sales and shorts', x[1], v3);
          tot += v3;
        }
      });
    });
    var L = Object.keys(links).map(function (k) {
      var ab = k.split('\u0001');
      return { source: ab[0], target: ab[1], value: links[k] };
    });
    return L.length ? { links: L, tot: tot } : null;
  }
  function moneyFlowCard(d) {
    var mf = moneyFlowModel(d);
    if (!mf) return '';
    return (
      '<section class="card wide"><h2>Money flow</h2><p class="sub">Every dividend, private-company income and share sale in the log, from where the money came from (left) to the player who got it (right): ' +
      esc(d.money(mf.tot)) +
      ' in all. Hover a band for the amount.</p><div class="chart" id="c-mflow"></div></section>'
    );
  }
  // a flow (Sankey) chart, used by Train flows and Money flow
  function ecSankey(w, el, links, colOf, dark, m, h, order) {
    var C = ecInk(dark),
      names = (order || []).slice();
    links.forEach(function (l) {
      [l.source, l.target].forEach(function (n) {
        if (names.indexOf(n) < 0) names.push(n);
      });
    });
    var ch = ecInit(w, el, h || Math.max(260, names.length * 22));
    ch.setOption({
      animationDuration: 450,
      textStyle: { fontFamily: 'inherit' },
      aria: { enabled: true },
      tooltip: {
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        confine: true,
        formatter: function (p) {
          return p.dataType === 'edge'
            ? esc(p.data.source) +
                ' → ' +
                esc(p.data.target) +
                ': <b>' +
                esc(m ? m(p.data.value) : p.data.value) +
                '</b>'
            : esc(p.name) + ': <b>' + esc(m ? m(p.value) : p.value) + '</b>';
        }
      },
      series: [
        {
          type: 'sankey',
          left: 4,
          right: 130,
          top: 6,
          bottom: 6,
          nodeWidth: 12,
          nodeGap: 7,
          draggable: false,
          layoutIterations: order ? 0 : 32,
          emphasis: { focus: 'adjacency' },
          data: names.map(function (n) {
            return { name: n, itemStyle: { color: colOf(n) || C.mut, borderColor: colOf(n) || C.mut } };
          }),
          links: links,
          lineStyle: { color: 'gradient', opacity: dark ? 0.38 : 0.3, curveness: 0.5 },
          label: { color: C.ink, fontSize: 11.5 }
        }
      ]
    });
  }
  // ---------- More pictures of the game: train graveyard, money map, pressure gauge, ownership streamgraph ----------
  // 4 Score race: animated bars, can be saved as a video (WebM, made by the browser itself)
  function raceCard(d) {
    var V = d.valueHistory;
    if (!V || !V.labels || V.labels.length < 3) return '';
    var canRec = false;
    try {
      canRec = typeof MediaRecorder !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream;
    } catch (e) {}
    return (
      '<section class="card wide"><h2>Score race</h2><p class="sub">Player value round by round as a race. <button class="lnk" id="race-play">▶ play</button> · speed <button class="lnk rsp" data-s="1">1×</button> <button class="lnk rsp" data-s="2">2×</button> <button class="lnk rsp" data-s="4">4×</button>' +
      (canRec
        ? ' · <button class="lnk" id="race-rec" title="Plays the race once and saves it as a WebM video file, made by your browser">⬇ save as video</button>'
        : '') +
      '</p><canvas id="race-cv" style="width:100%;border-radius:8px;display:block"></canvas></section>'
    );
  }
  // one frame of the score race (bars sliding between rounds), drawn on a canvas
  function raceDraw(cv, d, pal, dark, m, pos) {
    var V = d.valueHistory,
      n = V.labels.length,
      i0 = Math.max(0, Math.min(n - 1, Math.floor(pos))),
      i1 = Math.min(n - 1, i0 + 1),
      f = Math.max(0, Math.min(1, pos - i0));
    var ctx = cv.getContext('2d'),
      W = cv.width,
      H = cv.height,
      P = d.players.length,
      top = 46,
      rowH = (H - top - 40) / P;
    var at = function (i) {
      return d.players.map(function (p, k) {
        var v = V.series[k][i];
        return v == null ? 0 : v;
      });
    };
    var a = at(i0),
      b = at(i1),
      val = a.map(function (x, k) {
        return x + (b[k] - x) * f;
      });
    var rk = function (arr) {
      var o = arr
          .map(function (v, k) {
            return { k: k, v: v };
          })
          .sort(function (x, y) {
            return y.v - x.v;
          }),
        r = [];
      o.forEach(function (x, j) {
        r[x.k] = j;
      });
      return r;
    };
    var ra = rk(a),
      rb = rk(b),
      mx = Math.max.apply(null, val.concat([1])) * 1.08;
    ctx.fillStyle = dark ? '#1a1a19' : '#fcfcfb';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = dark ? '#f0efec' : '#0b0b0b';
    ctx.font = '600 22px system-ui,sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(d.title + ' · score race', 16, 24);
    ctx.textAlign = 'right';
    ctx.font = '700 40px system-ui,sans-serif';
    ctx.fillStyle = dark ? 'rgba(240,239,236,.35)' : 'rgba(11,11,11,.3)';
    ctx.fillText(V.labels[f < 0.5 ? i0 : i1], W - 16, H - 30);
    ctx.textAlign = 'left';
    d.players.forEach(function (p, k) {
      var y = top + (ra[k] + (rb[k] - ra[k]) * (f * f * (3 - 2 * f))) * rowH,
        bw = Math.max(2, ((W - 200) * val[k]) / mx),
        col = pal[p.idx % pal.length];
      ctx.fillStyle = col;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(120, y + 5, bw, rowH - 10, 5);
      else ctx.rect(120, y + 5, bw, rowH - 10);
      ctx.fill();
      ctx.fillStyle = dark ? '#c3c2b7' : '#52514e';
      ctx.font = '600 15px system-ui,sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(p.name, 112, y + rowH / 2);
      ctx.textAlign = 'left';
      ctx.fillStyle = dark ? '#f0efec' : '#0b0b0b';
      ctx.font = '600 14px system-ui,sans-serif';
      ctx.fillText(m(Math.round(val[k])), 128 + bw, y + rowH / 2);
    });
  }
  // 30 Game poster: one picture of the whole game
  function posterCard(d) {
    if (!d.valueHistory || d.valueHistory.labels.length < 2) return '';
    return (
      '<section class="card"><h2>Game poster</h2><p class="sub">The whole game on one picture' +
      (d.finished ? '' : ' (so far)') +
      '. <button class="lnk" id="pst-copy">copy</button> · <button class="lnk" id="pst-save">save as PNG</button></p><canvas id="pst-cv" width="1080" height="1350" style="width:100%;max-width:440px;display:block;margin:0 auto;border-radius:8px"></canvas></section>'
    );
  }
  // the game poster: the whole game on one picture, drawn on a canvas
  function posterDraw(cv, d, pal, dark, m) {
    var ctx = cv.getContext('2d'),
      W = cv.width,
      H = cv.height,
      V = d.valueHistory;
    var bg = dark ? '#151514' : '#f6f5ef',
      ink = dark ? '#f0efec' : '#141412',
      mut = dark ? '#9a9890' : '#6a6862',
      line = dark ? '#2e2e2b' : '#dcdbd2';
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    var ranked = d.players.slice().sort(function (a, b) {
        return b.value - a.value;
      }),
      win = ranked[0];
    ctx.fillStyle = pal[win.idx % pal.length];
    ctx.fillRect(0, 0, W, 14);
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = ink;
    ctx.font = '800 150px system-ui,sans-serif';
    ctx.fillText(d.title, 70, 210);
    ctx.font = '500 34px system-ui,sans-serif';
    ctx.fillStyle = mut;
    ctx.fillText(
      d.players.length +
        ' players · ' +
        V.labels.length +
        ' rounds · ' +
        (d.finished ? 'final' : 'after ' + d.roundLabel) +
        ' · phase ' +
        d.phase,
      74,
      268
    );
    ctx.fillStyle = ink;
    ctx.font = '700 58px system-ui,sans-serif';
    ctx.fillText((d.finished ? '🏆 ' : '▲ ') + win.name, 70, 370);
    ctx.font = '500 34px system-ui,sans-serif';
    ctx.fillStyle = mut;
    ctx.fillText((d.finished ? 'won with ' : 'leads with ') + m(win.value), 74, 418);
    // standings
    var mx = win.value || 1;
    ranked.forEach(function (p, i) {
      var y = 480 + i * 64,
        col = pal[p.idx % pal.length];
      ctx.fillStyle = mut;
      ctx.font = '600 30px system-ui,sans-serif';
      ctx.fillText(i + 1 + '.', 70, y + 34);
      ctx.fillStyle = ink;
      ctx.fillText(p.name, 120, y + 34);
      ctx.fillStyle = col;
      ctx.fillRect(420, y + 10, (460 * p.value) / mx, 30);
      ctx.fillStyle = ink;
      ctx.font = '600 26px system-ui,sans-serif';
      ctx.fillText(m(p.value), 420 + (460 * p.value) / mx + 12, y + 34);
    });
    // value lines
    var cy0 = 480 + ranked.length * 64 + 30,
      ch = 330,
      cx0 = 70,
      cw = W - 140,
      all = [];
    V.series.forEach(function (s) {
      s.forEach(function (v) {
        if (v != null) all.push(v);
      });
    });
    var vmax = Math.max.apply(null, all),
      vmin = Math.min.apply(null, all.concat([0]));
    ctx.strokeStyle = line;
    ctx.lineWidth = 2;
    ctx.strokeRect(cx0, cy0, cw, ch);
    d.players.forEach(function (p, k) {
      ctx.strokeStyle = pal[p.idx % pal.length];
      ctx.lineWidth = 6;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      var st = false;
      V.series[k].forEach(function (v, i) {
        if (v == null) return;
        var x = cx0 + 10 + ((cw - 20) * i) / (V.labels.length - 1),
          y = cy0 + ch - 10 - ((ch - 20) * (v - vmin)) / (vmax - vmin || 1);
        if (!st) {
          ctx.moveTo(x, y);
          st = true;
        } else ctx.lineTo(x, y);
      });
      ctx.stroke();
    });
    // three facts
    var facts = [],
      best = null;
    (d.routes || []).forEach(function (r) {
      r.corps.forEach(function (c) {
        (c.trains || []).forEach(function (t) {
          var v = moneyNum(t.rev);
          if (!best || v > best.v) best = { v: v, c: c.corp, t: t.train, r: shortRound(r.label) };
        });
      });
    });
    if (best) facts.push(['Best train run', m(best.v), best.c + ' ' + best.t + ' · ' + best.r]);
    var climb = null;
    (d.ticker || []).forEach(function (t) {
      if (t.first && t.price && (!climb || t.price / t.first > climb.x))
        climb = { x: t.price / t.first, n: t.name, a: t.first, b: t.price };
    });
    if (climb) facts.push(['Biggest climb', climb.n, m(climb.a) + ' → ' + m(climb.b)]);
    var nt = ((d.analysis && d.analysis.trains) || []).length;
    facts.push([
      'Trains bought',
      String(nt),
      (d.trainGroups || []).reduce(function (a, g) {
        return a + (g.rusted || 0);
      }, 0) + ' rusted'
    ]);
    var fy = cy0 + ch + 50;
    facts.forEach(function (fc, i) {
      var x = 70 + i * 330;
      ctx.fillStyle = mut;
      ctx.font = '600 24px system-ui,sans-serif';
      ctx.fillText(fc[0].toUpperCase(), x, fy);
      ctx.fillStyle = ink;
      ctx.font = '700 44px system-ui,sans-serif';
      ctx.fillText(fc[1], x, fy + 52);
      ctx.fillStyle = mut;
      ctx.font = '500 24px system-ui,sans-serif';
      ctx.fillText(fc[2], x, fy + 88);
    });
    ctx.fillStyle = mut;
    ctx.font = '500 22px system-ui,sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('18xx-JNNstats', W - 70, H - 40);
    ctx.textAlign = 'left';
  }
  // 31 Train graveyard: every train that rusted or was removed, when, and who lost it
  function graveyardModel(d) {
    return memo(d, 'graveyardModel', function () {
      return graveyardModel_(d);
    });
  }
  // Train graveyard: every time trains rusted or were removed, and which companies lost them
  function graveyardModel_(d) {
    var GL = d.gameLog;
    if (!GL) return null;
    var price = {};
    (d.trainGroups || []).forEach(function (g) {
      (g.names || [g.sym]).forEach(function (n) {
        price[n] = price[n.replace(/\*$/, '')] = g.price;
      });
    });
    var graves = [],
      lost = {},
      obs = [],
      byKey = {};
    GL.rounds.forEach(function (r) {
      r.lines.forEach(function (ln, li) {
        var ob = /Event:\s*(.+?) trains? (?:are|become) obsolete/i.exec(ln.msg);
        if (ob) {
          obs = ob[1].split(/,\s*/);
          return;
        }
        if (/Event:\s*Obsolete trains rust/i.test(ln.msg)) {
          // titles like 1846: a company's obsolete trains rust right after it runs them
          var co = null,
            k2 = 0;
          for (var j = li - 1; j >= 0; j--) {
            var y2 = /^(\S+) runs an? (\S+) train/.exec(r.lines[j].msg);
            if (!y2) break;
            co = y2[1];
            if (obs.indexOf(y2[2]) >= 0) k2++;
          }
          if (!co || !k2) return;
          var gk = r.label + '|' + obs.join(','),
            gr = byKey[gk];
          if (!gr) {
            gr = byKey[gk] = { types: obs.slice(), how: 'rusted', when: shortRound(r.label), who: [], n: 0, v: 0 };
            graves.push(gr);
          }
          var pr2 = price[obs[0]] || 0;
          gr.who.push({ c: co, n: k2 });
          gr.n += k2;
          gr.v += k2 * pr2;
          lost[co] = lost[co] || { n: 0, v: 0 };
          lost[co].n += k2;
          lost[co].v += k2 * pr2;
          return;
        }
        var x =
          /Event:\s*(.+?) trains? (rust|are removed|become obsolete|are obsolete|obsolete)[^(]*(?:\(\s*(.*?)\s*\))?/i.exec(
            ln.msg
          );
        if (!x) return;
        var who = (x[3] || '')
          .split(/,\s*/)
          .map(function (s2) {
            var y = /^(\S+)\s*x(\d+)/.exec(s2.trim());
            return y ? { c: y[1], n: +y[2] } : null;
          })
          .filter(Boolean);
        var types = x[1].split(/,\s*/),
          val = 0,
          cnt = 0;
        who.forEach(function (q) {
          cnt += q.n;
          lost[q.c] = lost[q.c] || { n: 0, v: 0 };
          lost[q.c].n += q.n;
          var pr = price[types[0]] || 0;
          lost[q.c].v += q.n * pr;
          val += q.n * pr;
        });
        graves.push({
          types: types,
          how: /rust/i.test(x[2]) ? 'rusted' : /removed/i.test(x[2]) ? 'removed' : 'obsolete',
          when: shortRound(r.label),
          who: who,
          n: cnt,
          v: val
        });
      });
    });
    return { graves: graves, lost: lost };
  }
  function graveyardCard(d) {
    var GM = graveyardModel(d);
    if (!GM) return '';
    var graves = GM.graves,
      lost = GM.lost;
    if (!graves.length) return '';
    var col = corpCol(d),
      m = d.money;
    var tomb = function (g) {
      return (
        '<div class="tomb"><div class="tt">R.I.P.</div><div class="tn">' +
        esc(g.types.join(', ')) +
        '</div><div class="tw2">' +
        esc(g.how) +
        ' in ' +
        esc(g.when) +
        '</div><div class="tc">' +
        (g.n ? g.n + ' train' + (g.n === 1 ? '' : 's') + (g.v ? ' · ' + esc(m(g.v)) : '') : 'none in play') +
        '</div><div class="tl2">' +
        g.who
          .map(function (q) {
            return sqw(col[q.c]) + esc(q.c) + ' ×' + q.n;
          })
          .join('<br>') +
        '</div></div>'
      );
    };
    var lr = Object.keys(lost).sort(function (a, b) {
      return lost[b].v - lost[a].v || lost[b].n - lost[a].n;
    });
    return (
      '<section class="card wide"><h2>Train graveyard</h2><p class="sub">Every time trains rusted or were removed, and which companies lost them. In titles where obsolete trains rust after their last run, each company\'s loss is counted when it happens. Value is the list price paid for them.</p><div class="tombs">' +
      graves.map(tomb).join('') +
      '</div>' +
      (lr.length
        ? '<p class="sub" style="margin-top:8px">Hardest hit: ' +
          lr
            .map(function (c) {
              return (
                sqw(col[c]) + '<b>' + esc(c) + '</b> ' + lost[c].n + (lost[c].v ? ' (' + esc(m(lost[c].v)) + ')' : '')
              );
            })
            .join(' · ') +
          '</p>'
        : '') +
      '</section>'
    );
  }
  // 33 Money map: where on the board the revenue was earned
  function moneyMapModel(d) {
    return memo(d, 'moneyMapModel', function () {
      return moneyMapModel_(d);
    });
  }
  // Money map: each run's revenue shared out over its stops by their value, summed per hex
  function moneyMapModel_(d) {
    if (!d.hexMap || !d.routes || !d.routes.length) return null;
    var byId = {};
    d.hexMap.hexes.forEach(function (h) {
      byId[h.id] = h;
    });
    var cnt = {},
      mx = 0,
      tot = 0;
    d.routes.forEach(function (R) {
      R.corps.forEach(function (C) {
        (C.trains || []).forEach(function (t) {
          var rev = moneyNum(t.rev);
          if (!rev) return;
          var ids = String(t.stops)
            .split(' + ')[0]
            .split('-')
            .filter(function (x) {
              return !/^\(/.test(x);
            })
            .map(function (x) {
              return x.replace(/[[\]()]/g, '').trim();
            })
            .filter(function (x) {
              return byId[x];
            });
          var w = ids.map(function (id) {
            var st = (byId[id].st || []).filter(function (s2) {
              return s2.v != null;
            });
            return st.length
              ? Math.max(
                  1,
                  Math.max.apply(
                    null,
                    st.map(function (s2) {
                      return s2.v;
                    })
                  )
                )
              : 1;
          });
          var sw =
            w.reduce(function (a, b) {
              return a + b;
            }, 0) || 1;
          ids.forEach(function (id, i) {
            cnt[id] = (cnt[id] || 0) + (rev * w[i]) / sw;
          });
          tot += rev;
        });
      });
    });
    Object.keys(cnt).forEach(function (k) {
      cnt[k] = Math.round(cnt[k]);
      if (cnt[k] > mx) mx = cnt[k];
    });
    return mx ? { cnt: cnt, max: mx, tot: tot } : null;
  }
  function moneyMapCard(d) {
    var mm = moneyMapModel(d);
    if (!mm) return '';
    var byId = {};
    d.hexMap.hexes.forEach(function (h) {
      byId[h.id] = h;
    });
    var top = Object.keys(mm.cnt)
      .sort(function (a, b) {
        return mm.cnt[b] - mm.cnt[a];
      })
      .slice(0, 5);
    var u = 26,
      G = hexPos(d, u),
      flat = G.flat,
      o = [
        '<svg viewBox="0 0 ' +
          G.W.toFixed(0) +
          ' ' +
          G.H.toFixed(0) +
          '" role="img" aria-label="Money map" style="max-width:760px;width:100%;display:block;margin:0 auto">'
      ];
    var poly = function (cx, cy, r) {
      var pts = [];
      for (var a = 0; a < 6; a++) {
        var rad = (((flat ? 0 : 30) + a * 60) * Math.PI) / 180;
        pts.push((cx + r * Math.cos(rad)).toFixed(1) + ',' + (cy + r * Math.sin(rad)).toFixed(1));
      }
      return pts.join(' ');
    };
    var topSet = {};
    top.forEach(function (id, i) {
      topSet[id] = i + 1;
    });
    d.hexMap.hexes.forEach(function (h) {
      var c = G.pos[h.id],
        v = mm.cnt[h.id] || 0,
        f = v / mm.max;
      o.push(
        '<polygon points="' +
          poly(c[0], c[1], u - 1) +
          '" fill="' +
          (v
            ? 'color-mix(in srgb,#f2b31b ' +
              Math.round(12 + 88 * Math.sqrt(f)) +
              '%,color-mix(in srgb,var(--text-muted) 16%,var(--surface-1)))'
            : 'color-mix(in srgb,var(--text-muted) 16%,var(--surface-1))') +
          '" stroke="var(--grid)" stroke-width="1"><title>' +
          esc(h.id + (h.loc ? ' ' + h.loc : '') + (v ? ': about ' + d.money(v) + ' of run revenue' : ': no revenue')) +
          '</title></polygon>'
      );
      if (topSet[h.id])
        o.push(
          '<text x="' +
            c[0].toFixed(1) +
            '" y="' +
            (c[1] + 4).toFixed(1) +
            '" text-anchor="middle" style="font-size:12px;font-weight:800;fill:#111;pointer-events:none">' +
            topSet[h.id] +
            '</text>'
        );
    });
    o.push('</svg>');
    return (
      '<section class="card wide"><h2>Money map</h2><p class="sub">Where the money was earned: each run\'s revenue shared out over its stops by their value on the board. The brighter the hex, the more. Hover a hex for its amount. Top five: ' +
      top
        .map(function (id, i) {
          return i + 1 + ' <b>' + esc(byId[id].loc || id) + '</b> ' + esc(d.money(mm.cnt[id]));
        })
        .join(' · ') +
      '.</p>' +
      o.join('') +
      '</section>'
    );
  }
  // 34 Company report cards: a grade per company
  function reportCardsCard(d) {
    var A = d.analysis || {},
      track = {};
    (A.track || []).forEach(function (t) {
      track[t.corp] = t;
    });
    var buys = {};
    (A.trains || []).forEach(function (t) {
      buys[t.buyer] = buys[t.buyer] || { n: 0, v: 0 };
      buys[t.buyer].n++;
      buys[t.buyer].v += t.price || 0;
    });
    var rows = (d.ticker || [])
      .filter(function (t) {
        return t.first && track[t.name];
      })
      .map(function (t) {
        var c = d.corps.filter(function (x) {
            return x.name === t.name;
          })[0] || { oh: [] },
          oh = c.oh || [],
          runs = oh.filter(function (o) {
            return o.revenue > 0;
          });
        var paid = oh.filter(function (o) {
            return o.kind === 'payout';
          }).length,
          held = oh.filter(function (o) {
            return o.kind === 'withhold';
          }).length,
          half = oh.filter(function (o) {
            return o.kind === 'half';
          }).length;
        var pl = presLine(d, t.name) || [],
          pres = [];
        pl.forEach(function (p) {
          if (p && pres.indexOf(p) < 0) pres.push(p);
        });
        return {
          n: t.name,
          col: t.color,
          first: t.first,
          price: t.price,
          growth: t.price / t.first,
          rev: track[t.name].rev,
          runs: track[t.name].runs || runs.length,
          avg: track[t.name].runs ? track[t.name].rev / track[t.name].runs : 0,
          paid: paid,
          held: held,
          half: half,
          buys: buys[t.name] || { n: 0, v: 0 },
          pres: pres,
          closed: t.closed,
          into: t.into
        };
      });
    if (rows.length < 2) return '';
    var rankBy = function (f) {
      var s = rows.slice().sort(function (a, b) {
        return f(a) - f(b);
      });
      rows.forEach(function (r) {
        r.sc = (r.sc || 0) + s.indexOf(r) / (rows.length - 1);
      });
    };
    rankBy(function (r) {
      return r.growth;
    });
    rankBy(function (r) {
      return r.avg;
    });
    rankBy(function (r) {
      return (r.paid + r.half / 2) / Math.max(1, r.paid + r.held + r.half);
    });
    rows.forEach(function (r) {
      var sc = r.sc / 3;
      r.g = sc >= 0.8 ? 'A' : sc >= 0.6 ? 'B' : sc >= 0.4 ? 'C' : sc >= 0.2 ? 'D' : 'E';
    });
    rows.sort(function (a, b) {
      return b.sc - a.sc;
    });
    var m = d.money,
      gc = { A: '#2e9e5b', B: '#6aa84f', C: '#c9a227', D: '#e07b39', E: '#d9534f' };
    return (
      '<section class="card wide"><h2>Company report cards</h2><p class="sub">A grade for each company, from its share price growth, its revenue per run and how often it paid out, compared with the other companies in this game.</p><div class="rcs">' +
      rows
        .map(function (r) {
          return (
            '<div class="rc"><div class="rch">' +
            sqw(r.col) +
            '<b>' +
            esc(r.n) +
            '</b><span class="grade" style="background:' +
            gc[r.g] +
            '">' +
            r.g +
            '</span></div><table class="tight"><tbody>' +
            '<tr><td>Share price</td><td>' +
            esc(m(r.first)) +
            ' → ' +
            esc(m(r.price)) +
            ' (' +
            (r.growth >= 1 ? '×' + r.growth.toFixed(1) : '−' + Math.round((1 - r.growth) * 100) + '%') +
            ')</td></tr>' +
            '<tr><td>Revenue</td><td>' +
            esc(m(r.rev)) +
            ' in ' +
            r.runs +
            ' runs (' +
            esc(m(Math.round(r.avg))) +
            ' each)</td></tr>' +
            '<tr><td>Paid out</td><td>' +
            r.paid +
            ' of ' +
            (r.paid + r.held + r.half) +
            ' times' +
            (r.half ? ', ' + r.half + ' half' : '') +
            '</td></tr>' +
            '<tr><td>Trains bought</td><td>' +
            r.buys.n +
            (r.buys.v ? ' for ' + esc(m(r.buys.v)) : '') +
            '</td></tr>' +
            '<tr><td>President' +
            (r.pres.length > 1 ? 's' : '') +
            '</td><td>' +
            esc(r.pres.join(' → ') || '–') +
            '</td></tr>' +
            (r.closed || r.into
              ? '<tr><td>End</td><td>' + esc(r.into ? 'merged into ' + r.into : 'closed') + '</td></tr>'
              : '') +
            '</tbody></table></div>'
          );
        })
        .join('') +
      '</div></section>'
    );
  }
  // 35 Pressure gauge: how close the bank, the trains, the certificate limit and the game end are
  function gaugeSvg(v, label, sub, col) {
    v = Math.max(0, Math.min(1, v || 0));
    var a = Math.PI * (1 - v),
      x = 60 + 46 * Math.cos(a),
      y = 62 - 46 * Math.sin(a);
    return (
      '<div class="gauge"><svg viewBox="0 0 120 74" width="120"><path d="M14 62 A46 46 0 0 1 106 62" fill="none" stroke="var(--grid)" stroke-width="10" stroke-linecap="round"/>' +
      (v > 0
        ? '<path d="M14 62 A46 46 0 0 1 ' +
          x.toFixed(1) +
          ' ' +
          y.toFixed(1) +
          '" fill="none" stroke="' +
          col +
          '" stroke-width="10" stroke-linecap="round"/>'
        : '') +
      '<text x="60" y="60" text-anchor="middle" style="font-size:19px;font-weight:700;fill:var(--text-primary)">' +
      Math.round(v * 100) +
      '%</text></svg><div class="gl2"><b>' +
      esc(label) +
      '</b><br><span>' +
      esc(sub) +
      '</span></div></div>'
    );
  }
  // Pressure gauge: how close the game is to its limits (bank, trains, certificates, phases, game end)
  function gaugeCard(d) {
    var m = d.money,
      g = [],
      gc = function (v) {
        return v >= 0.85 ? '#d9534f' : v >= 0.6 ? '#e0a419' : '#2e9e5b';
      };
    var bank0 = d.primer && d.primer.bank;
    if (!bank0 && d.bank <= 0 && !(d.primer && d.primer.bankUnlimited))
      g.push(gaugeSvg(1, 'Bank', 'broken', '#d9534f'));
    if (bank0) {
      var bv = 1 - Math.max(0, d.bank) / bank0;
      g.push(gaugeSvg(bv, 'Bank', d.bank <= 0 ? 'broken' : m(d.bank) + ' of ' + m(bank0) + ' left', gc(bv)));
    }
    var TG = (d.trainGroups || []).filter(function (t) {
        return !t.unlimited && t.total;
      }),
      tot = 0,
      gone = 0;
    TG.forEach(function (t) {
      tot += t.total;
      gone += t.total - (t.available || 0);
    });
    var nx = TG.filter(function (t) {
      return t.available > 0;
    })[0];
    if (tot)
      g.push(
        gaugeSvg(
          gone / tot,
          'Trains',
          nx ? nx.available + ' × ' + nx.sym + ' still to buy' : 'all limited trains sold',
          gc(gone / tot)
        )
      );
    var cp = d.players
      .map(function (p) {
        return { n: p.name, v: p.certLimit ? p.certs / p.certLimit : 0, s: p.certs + ' / ' + p.certLimit };
      })
      .sort(function (a, b) {
        return b.v - a.v;
      })[0];
    if (cp && cp.v) g.push(gaugeSvg(cp.v, 'Certificate limit', cp.n + ': ' + cp.s, gc(cp.v)));
    var ph = d.phases || [],
      pi = ph
        .map(function (p) {
          return p.status;
        })
        .indexOf('current');
    if (ph.length > 1 && pi >= 0) {
      var pv = pi / (ph.length - 1);
      g.push(
        gaugeSvg(
          pv,
          'Phases',
          'phase ' + (pi + 1) + ' of ' + ph.length + (String(d.phase) !== String(pi + 1) ? ' (' + d.phase + ')' : ''),
          gc(pv)
        )
      );
    }
    var trig = d.live && d.live.end && d.live.end.triggered;
    g.push(
      gaugeSvg(
        d.finished
          ? 1
          : trig
            ? 0.9
            : Math.max(
                pi >= 0 && ph.length > 1 ? pi / (ph.length - 1) : 0,
                bank0 ? 1 - Math.max(0, d.bank) / bank0 : 0
              ) * 0.85,
        'Game end',
        d.finished ? 'game over' : trig ? 'end triggered' : 'not triggered yet',
        d.finished || trig ? '#d9534f' : '#8a8a8a'
      )
    );
    return g.length
      ? '<section class="card"><h2>Pressure gauge</h2><p class="sub">How close the game is to its limits: green is far off, yellow is getting close, red is at the limit.</p><div class="gauges">' +
          g.join('') +
          '</div></section>'
      : '';
  }
  // 36 Ownership streamgraph: the value of player-held shares over time, by player or by company
  function streamModel(d, by) {
    var O = d.analysis && d.analysis.own,
      P = d.prices;
    if (!O || !P) return null;
    var pidx = {};
    P.series.forEach(function (s2) {
      pidx[s2.name] = s2;
    });
    var out = {};
    Object.keys(O.corps).forEach(function (cn) {
      var ps = pidx[cn];
      if (!ps) return;
      Object.keys(O.corps[cn]).forEach(function (pl) {
        O.corps[cn][pl].forEach(function (pct, i) {
          var k = P.labels.indexOf(O.labels[i]),
            pr = k >= 0 ? ps.values[k] : null;
          if (!pct || !pr) return;
          var key = by === 'company' ? cn : pl;
          (out[key] =
            out[key] ||
            O.labels.map(function () {
              return 0;
            }))[i] += (pct * pr) / 10;
        });
      });
    });
    return { labels: O.labels, series: out };
  }
  // Ownership streamgraph: the market value of all shares held, by player or by company
  function streamCard(d) {
    if (!streamModel(d, 'player')) return '';
    var by = ST.streamBy === 'company' ? 'company' : 'player';
    return (
      '<section class="card wide"><h2>Ownership streamgraph</h2><p class="sub">The market value of all shares held by players, round by round, split by ' +
      by +
      '. <span class="pvt">' +
      [
        ['player', 'by player'],
        ['company', 'by company']
      ]
        .map(function (x) {
          return (
            '<button class="lnk stb' + (x[0] === by ? ' on' : '') + '" data-b="' + x[0] + '">' + x[1] + '</button>'
          );
        })
        .join(' · ') +
      '</span></p><div class="chart" id="c-stream"></div></section>'
    );
  }
  function ecStream(w, el, d, pal, dark, m) {
    var by = ST.streamBy === 'company' ? 'company' : 'player',
      sm = streamModel(d, by),
      C = ecInk(dark),
      cc = corpCol(d),
      pc = {};
    d.players.forEach(function (p) {
      pc[p.name] = pal[p.idx % pal.length];
    });
    var keys = Object.keys(sm.series),
      data = [];
    keys.forEach(function (k) {
      sm.series[k].forEach(function (v, i) {
        data.push([i, Math.round(v), k]);
      });
    });
    var ch = ecInit(w, el, 300);
    ch.setOption({
      animationDuration: 450,
      textStyle: { fontFamily: 'inherit' },
      aria: { enabled: true },
      color: keys.map(function (k) {
        return by === 'company' ? displayColor(cc[k] || '#999', dark) : pc[k] || '#999';
      }),
      tooltip: {
        trigger: 'axis',
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        confine: true,
        axisPointer: { type: 'line', lineStyle: { color: C.mut } },
        formatter: function (ps) {
          var i = ps[0].value[0];
          return (
            '<div style="color:#898781">' +
            esc(sm.labels[i]) +
            '</div>' +
            ps
              .filter(function (p) {
                return p.value[1] > 0;
              })
              .sort(function (a, b) {
                return b.value[1] - a.value[1];
              })
              .map(function (p) {
                return '<div>' + esc(p.value[2]) + ': <b>' + esc(m(p.value[1])) + '</b></div>';
              })
              .join('')
          );
        }
      },
      legend: {
        data: keys,
        top: 0,
        textStyle: { color: C.ink, fontSize: 11.5 },
        icon: 'roundRect',
        itemWidth: 10,
        itemHeight: 10
      },
      singleAxis: {
        type: 'value',
        min: 0,
        max: sm.labels.length - 1,
        top: 34,
        bottom: 30,
        left: 24,
        right: 30,
        axisLine: { lineStyle: { color: C.grid } },
        splitLine: { show: false },
        axisLabel: {
          color: C.mut,
          fontSize: 10.5,
          formatter: function (v) {
            return Number.isInteger(v) ? sm.labels[v] || '' : '';
          }
        }
      },
      series: [{ type: 'themeRiver', data: data, label: { show: false }, emphasis: { focus: 'self' } }]
    });
  }

  // ---------- Progress vs friends: decision score, style fingerprint, career ----------
  function presAt(d) {
    // president of each company per label
    var O = d.analysis && d.analysis.own,
      out = {};
    if (!O)
      return {
        get: function () {
          return null;
        }
      };
    Object.keys(O.corps).forEach(function (cn) {
      out[cn] = presLine(d, cn);
    });
    return {
      get: function (cn, label) {
        var i = O.labels.indexOf(label);
        return out[cn] && i >= 0 ? out[cn][i] : null;
      },
      all: out
    };
  }
  // per player facts used by the scores and styles (presidencies, buys, sales, payouts, trains, investments); worked out once per data model
  function playerFacts(d) {
    return memo(d, 'playerFacts', function () {
      return playerFacts_(d);
    });
  }
  function playerFacts_(d) {
    var A = d.analysis || {},
      P = presAt(d),
      tk = {};
    (d.ticker || []).forEach(function (t) {
      tk[t.name] = t;
    });
    var GL = d.gameLog,
      buysN = {},
      sellsN = {};
    if (GL)
      GL.rounds.forEach(function (r) {
        r.lines.forEach(function (ln) {
          d.players.forEach(function (p) {
            if (ln.msg.indexOf(p.name + ' ') !== 0) return;
            var rest = ln.msg.slice(p.name.length + 1);
            if (/^(buys|pars) /.test(rest) && /share|pars/.test(rest)) buysN[p.name] = (buysN[p.name] || 0) + 1;
          });
        });
      });
    (A.sales || []).forEach(function (x) {
      sellsN[x.who] = (sellsN[x.who] || 0) + x.n;
    });
    var GM = graveyardModel(d),
      lostBy = {};
    if (GM)
      GM.graves.forEach(function (g) {
        g.who.forEach(function (q) {
          var lab = g.when;
          var pr = P.get(q.c, lab);
          if (pr) lostBy[pr] = (lostBy[pr] || 0) + q.n;
        });
      });
    var spent = {};
    (A.cash || []).forEach(function (c) {
      Object.keys(c.pp).forEach(function (n) {
        spent[n] = (spent[n] || 0) + (c.pp[n].buys || 0);
      });
    });
    return d.players.map(function (p) {
      var f = { name: p.name };
      var sl = (A.sales || []).filter(function (x) {
          return x.who === p.name;
        }),
        sv = 0,
        miss = 0;
      sl.forEach(function (x) {
        var t = tk[x.corp];
        sv += x.per * x.n;
        if (t && t.price != null) miss += (t.price - x.per) * x.n;
      });
      f.sales = sv ? Math.max(0, Math.min(1, 0.5 - (0.5 * miss) / sv)) : null;
      f.salesMiss = miss;
      f.salesN = sellsN[p.name] || 0;
      var pres = [],
        grow = [],
        paid = 0,
        runs = 0;
      Object.keys(P.all || {}).forEach(function (cn) {
        if ((P.all[cn] || []).indexOf(p.name) >= 0) {
          pres.push(cn);
          var t = tk[cn];
          if (t && t.first && t.price) grow.push(t.price / t.first);
        }
      });
      d.corps.forEach(function (c) {
        (c.oh || []).forEach(function (o) {
          if (P.get(c.name, o.label) !== p.name) return;
          runs++;
          paid += o.kind === 'payout' ? 1 : o.kind === 'half' ? 0.5 : 0;
        });
      });
      f.pres = pres;
      f.growth = grow.length
        ? grow.reduce(function (a, b) {
            return a + b;
          }, 0) / grow.length
        : null;
      f.payout = runs ? paid / runs : null;
      f.runs = runs;
      var tb = (A.trains || []).filter(function (x) {
        return x.pres === p.name;
      }).length;
      f.trainsBought = tb;
      f.lost = lostBy[p.name] || 0;
      f.rust = tb ? 1 - Math.min(1, f.lost / tb) : null;
      var mo = (A.money || []).filter(function (x) {
        return x.name === p.name;
      })[0];
      f.div = mo ? mo.div : 0;
      f.spent = spent[p.name] || 0;
      f.ret = f.spent ? f.div / f.spent : null;
      f.buys = buysN[p.name] || 0;
      var H =
          d.holdings &&
          d.holdings.rows.filter(function (r) {
            return r.name === p.name;
          })[0],
        vals = H
          ? Object.keys(H.cells).map(function (k) {
              return H.cells[k].val || 0;
            })
          : [],
        tv = vals.reduce(function (a, b) {
          return a + b;
        }, 0);
      f.conc = tv ? Math.max.apply(null, vals) / tv : 0;
      var pf = (d.portfolio || []).filter(function (x) {
          return x.name === p.name;
        })[0],
        vh = d.valueHistory,
        k = d.players.indexOf(p),
        cs = [];
      if (pf && vh)
        pf.cash.forEach(function (c, i) {
          var v = vh.series[k] && vh.series[k][i];
          if (v > 0 && c != null) cs.push(Math.max(0, Math.min(1, c / v)));
        });
      f.cash = cs.length
        ? cs.reduce(function (a, b) {
            return a + b;
          }, 0) / cs.length
        : 0;
      return f;
    });
  }
  var DEC_PARTS = [
    ['sales', 'Share sales', 'Sold before prices fell rather than before they rose'],
    ['growth', 'Companies run', 'How the share price of the companies you ran grew, compared with the best'],
    ['payout', 'Paying out', 'How often your companies paid out (half counts half)'],
    ['rust', 'Trains kept', 'Trains bought as president that were not lost to rust'],
    ['ret', 'Investments', 'Dividends received for each money spent on shares, compared with the best'],
    ['value', 'Result', 'Your value compared with the leader']
  ];
  // Decision score: a rough 0–100 per player from what the log shows
  function decisionScores(d) {
    return memo(d, 'decisionScores', function () {
      return decisionScores_(d);
    });
  }
  function decisionScores_(d) {
    var F = playerFacts(d),
      rel = function (k) {
        var mx = Math.max.apply(
          null,
          F.map(function (f) {
            return f[k] || 0;
          }).concat([1e-9])
        );
        return F.map(function (f) {
          return f[k] == null ? null : Math.max(0, f[k]) / mx;
        });
      };
    var g = rel('growth'),
      rt = rel('ret'),
      vmax = Math.max.apply(
        null,
        d.players
          .map(function (p) {
            return p.value || 0;
          })
          .concat([1])
      );
    return F.map(function (f, i) {
      var parts = {
          sales: f.sales,
          growth: g[i],
          payout: f.payout,
          rust: f.rust,
          ret: rt[i],
          value: Math.max(0, d.players[i].value || 0) / vmax
        },
        have = Object.keys(parts).filter(function (k) {
          return parts[k] != null;
        });
      var sc = have.length
        ? Math.round(
            (have.reduce(function (a, k) {
              return a + parts[k];
            }, 0) /
              have.length) *
              100
          )
        : null;
      return { name: f.name, score: sc, parts: parts, facts: f };
    });
  }
  function decisionCard(d, pal) {
    if (!d.analysis) return '';
    var D = decisionScores(d).filter(function (x) {
      return x.score != null;
    });
    if (!D.length) return '';
    var pc = {};
    d.players.forEach(function (p) {
      pc[p.name] = pal[p.idx % pal.length];
    });
    D.sort(function (a, b) {
      return b.score - a.score;
    });
    var bar = function (v) {
      return v == null
        ? '<span style="color:var(--text-muted)">–</span>'
        : '<div class="dsb"><i style="width:' +
            Math.round(v * 100) +
            '%;background:' +
            (v >= 0.66 ? '#2e9e5b' : v >= 0.33 ? '#e0a419' : '#d9534f') +
            '"></i></div>';
    };
    var best = function (x) {
      var ks = DEC_PARTS.filter(function (p) {
        return x.parts[p[0]] != null;
      });
      if (ks.length < 2) return '';
      ks.sort(function (a, b) {
        return x.parts[b[0]] - x.parts[a[0]];
      });
      return 'strongest: ' + ks[0][1].toLowerCase() + ', weakest: ' + ks[ks.length - 1][1].toLowerCase();
    };
    return (
      '<section class="card wide"><h2>Decision score</h2><p class="sub">A rough score from 0 to 100 for each player, from what the log shows: ' +
      DEC_PARTS.map(function (p) {
        return '<b>' + p[1].toLowerCase() + '</b> (' + esc(p[2].toLowerCase()) + ')';
      }).join(', ') +
      '. Parts marked “compared with the best” are scaled so the best player in this game gets full marks. It measures outcomes, not skill: luck and table talk are not in the log.</p>' +
      '<div class="tw"><table class="tight"><thead><tr><th style="text-align:left">Player</th><th>Score</th>' +
      DEC_PARTS.map(function (p) {
        return '<th title="' + esc(p[2]) + '">' + esc(p[1]) + '</th>';
      }).join('') +
      '</tr></thead><tbody>' +
      D.map(function (x) {
        return (
          '<tr><td style="text-align:left"><i class="sw" style="background:' +
          pc[x.name] +
          '"></i><b>' +
          esc(x.name) +
          '</b><br><span style="font-size:11px;color:var(--text-secondary)">' +
          esc(best(x)) +
          '</span></td><td><b style="font-size:17px">' +
          x.score +
          '</b></td>' +
          DEC_PARTS.map(function (p) {
            return '<td>' + bar(x.parts[p[0]]) + '</td>';
          }).join('') +
          '</tr>'
        );
      }).join('') +
      '</tbody></table></div></section>'
    );
  }
  var STY_AX = [
    ['pres', 'Presidencies', 'Tycoon'],
    ['buys', 'Buying', 'Collector'],
    ['sells', 'Selling', 'Trader'],
    ['conc', 'Concentration', 'Specialist'],
    ['payout', 'Paying out', 'Dividend lover'],
    ['cash', 'Cash held', 'Banker'],
    ['trains', 'Trains bought', 'Railway builder']
  ];
  // Style fingerprint: how each player played, on seven axes scaled to the player who did the most
  function styleVectors(d) {
    return memo(d, 'styleVectors', function () {
      return styleVectors_(d);
    });
  }
  function styleVectors_(d) {
    var F = playerFacts(d),
      raw = F.map(function (f) {
        return {
          pres: f.pres.length,
          buys: f.buys,
          sells: f.salesN,
          conc: f.conc,
          payout: f.payout || 0,
          cash: f.cash,
          trains: f.trainsBought
        };
      });
    var mx = {};
    STY_AX.forEach(function (a) {
      mx[a[0]] = Math.max.apply(
        null,
        raw
          .map(function (r) {
            return r[a[0]];
          })
          .concat([1e-9])
      );
    });
    return F.map(function (f, i) {
      var v = {};
      STY_AX.forEach(function (a) {
        v[a[0]] = Math.round((raw[i][a[0]] / mx[a[0]]) * 100) / 100;
      });
      return { name: f.name, v: v, raw: raw[i] };
    });
  }
  function styleLabel(v) {
    var best = STY_AX.slice().sort(function (a, b) {
      return (v[b[0]] || 0) - (v[a[0]] || 0);
    })[0];
    return best[2];
  }
  function styleCard(d) {
    if (!d.analysis) return '';
    var S = styleVectors(d);
    return (
      '<section class="card wide"><h2>Style fingerprint</h2><p class="sub">How each player played this game, on seven axes, each scaled so the player who did the most of it reaches the edge. ' +
      S.map(function (x) {
        return '<b>' + esc(x.name) + '</b>: ' + esc(styleLabel(x.v));
      }).join(' · ') +
      '.</p><div class="chart" id="c-style"></div></section>'
    );
  }
  // the style radar chart, also used by Career
  function ecStyle(w, el, d, pal, dark, list, title) {
    var C = ecInk(dark),
      ch = ecInit(w, el, 340),
      pc = {};
    d.players.forEach(function (p) {
      pc[p.name] = pal[p.idx % pal.length];
    });
    ch.setOption({
      animationDuration: 450,
      textStyle: { fontFamily: 'inherit' },
      aria: { enabled: true },
      legend: { top: 0, textStyle: { color: C.ink, fontSize: 11.5 }, icon: 'roundRect', itemWidth: 10, itemHeight: 10 },
      tooltip: {
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        confine: true
      },
      radar: {
        center: ['50%', '57%'],
        radius: '66%',
        indicator: STY_AX.map(function (a) {
          return { name: a[1], max: 1 };
        }),
        axisName: { color: C.ink, fontSize: 11.5 },
        splitLine: { lineStyle: { color: C.grid } },
        splitArea: { show: false },
        axisLine: { lineStyle: { color: C.grid } }
      },
      series: [
        {
          type: 'radar',
          symbolSize: 4,
          data: list.map(function (x) {
            var c = x.color || pc[x.name] || '#999';
            return {
              name: x.name,
              value: STY_AX.map(function (a) {
                return x.v[a[0]] || 0;
              }),
              lineStyle: { color: c, width: 2.2 },
              itemStyle: { color: c },
              areaStyle: { color: c, opacity: 0.12 }
            };
          })
        }
      ]
    });
  }
  // Career: saved in this browser for each finished game opened here, plus the player's 18xx.games profile
  function careerLoad() {
    try {
      return JSON.parse(lsGet('xxStats.career') || '{}') || {};
    } catch (e) {
      return {};
    }
  }
  // keep a finished game's scores and style in the browser, for Career
  function careerSave(d) {
    if (!d.finished || !d.analysis) return;
    try {
      var C = careerLoad();
      C.games = C.games || {};
      if (C.games[d.id] && C.games[d.id].v === 2) return;
      var D = decisionScores(d),
        S = styleVectors(d),
        ranked = d.players.slice().sort(function (a, b) {
          return b.value - a.value;
        }),
        pl = {};
      d.players.forEach(function (p, i) {
        if (!p.uid) return;
        pl[p.uid] = { place: ranked.indexOf(p) + 1, value: p.value, dec: D[i].score, sty: S[i].v };
      });
      C.games[d.id] = { v: 2, t: d.title, at: Date.now(), n: d.players.length, pl: pl };
      var ids = Object.keys(C.games).sort(function (a, b) {
        return C.games[b].at - C.games[a].at;
      });
      ids.slice(200).forEach(function (k) {
        delete C.games[k];
      });
      lsSet('xxStats.career', JSON.stringify(C));
    } catch (e) {}
  }
  // Career: one player across the games opened in this window
  function careerCard(d, pal, me) {
    var who =
        ST.crWho &&
        d.players.some(function (p) {
          return p.name === ST.crWho;
        })
          ? ST.crWho
          : me || d.players[0].name,
      P = d.players.filter(function (p) {
        return p.name === who;
      })[0];
    if (!P || !P.uid) return '';
    var C = careerLoad().games || {},
      loc = Object.keys(C)
        .map(function (k) {
          return C[k];
        })
        .filter(function (g) {
          return g.pl && g.pl[P.uid];
        })
        .sort(function (a, b) {
          return a.at - b.at;
        });
    var h = [
      '<section class="card wide"><h2>Career</h2><p class="sub">One player across games. <select id="cr-who">' +
        d.players
          .map(function (p) {
            return '<option' + (p.name === who ? ' selected' : '') + '>' + esc(p.name) + '</option>';
          })
          .join('') +
        '</select></p>'
    ];
    var prof = ST.career && ST.career.uid === P.uid ? ST.career : null;
    if (privacyOn())
      h.push('<p class="sub">The profile part is not available in privacy mode (profile pages show real names).</p>');
    else if (!prof)
      h.push(
        '<p class="sub"><button class="lnk" id="cr-go">Load all finished games from ' +
          esc(who) +
          "'s 18xx.games profile</button> (reads the public profile page; scores only, nothing is replayed).</p>"
      );
    else if (prof.msg) h.push('<p class="sub">' + esc(prof.msg) + '</p>');
    else {
      var gs = prof.games
        .filter(function (g) {
          return g.result[P.uid] != null;
        })
        .sort(function (a, b) {
          return a.at < b.at ? -1 : 1;
        });
      var place = function (g) {
        var mine = g.result[P.uid];
        return (
          1 +
          Object.keys(g.result).filter(function (u) {
            return g.result[u] > mine;
          }).length
        );
      };
      var rows = gs.map(function (g) {
          return { t: g.title, p: place(g), n: Object.keys(g.result).length, at: g.at };
        }),
        wins = rows.filter(function (r) {
          return r.p === 1;
        }).length;
      var norm = rows.map(function (r) {
          return r.n > 1 ? 1 - (r.p - 1) / (r.n - 1) : 1;
        }),
        avgN = norm.length
          ? norm.reduce(function (a, b) {
              return a + b;
            }, 0) / norm.length
          : 0;
      var streak = 0;
      for (var i = rows.length - 1; i >= 0 && rows[i].p === 1; i--) streak++;
      var byT = {};
      rows.forEach(function (r) {
        var o = (byT[r.t] = byT[r.t] || { n: 0, w: 0, s: 0 });
        o.n++;
        if (r.p === 1) o.w++;
        o.s += r.n > 1 ? 1 - (r.p - 1) / (r.n - 1) : 1;
      });
      var last = rows.slice(-30);
      h.push(
        '<div class="crs"><div><b>' +
          rows.length +
          '</b><span>finished games</span></div><div><b>' +
          wins +
          '</b><span>wins (' +
          (rows.length ? Math.round((wins / rows.length) * 100) : 0) +
          '%)</span></div><div><b>' +
          Math.round(avgN * 100) +
          '</b><span>average placing score (100 = always first)</span></div><div><b>' +
          streak +
          '</b><span>win streak now</span></div></div>'
      );
      h.push(
        '<p class="sub" style="margin-top:8px">Last ' +
          last.length +
          ' games, oldest first (number = place):</p><div class="crd">' +
          last
            .map(function (r) {
              return (
                '<span title="' +
                esc(r.t + ': ' + r.p + ' of ' + r.n) +
                '" style="background:' +
                (r.p === 1 ? '#2e9e5b' : r.p === r.n ? '#d9534f' : '#8a8a8a') +
                '">' +
                r.p +
                '</span>'
              );
            })
            .join('') +
          '</div>'
      );
      h.push(
        '<div class="tw"><table class="tight"><thead><tr><th style="text-align:left">Title</th><th>Games</th><th>Wins</th><th>Placing score</th></tr></thead><tbody>' +
          Object.keys(byT)
            .sort(function (a, b) {
              return byT[b].n - byT[a].n;
            })
            .map(function (t) {
              var o = byT[t];
              return (
                '<tr><td style="text-align:left">' +
                esc(t) +
                '</td><td>' +
                o.n +
                '</td><td>' +
                o.w +
                '</td><td>' +
                Math.round((o.s / o.n) * 100) +
                '</td></tr>'
              );
            })
            .join('') +
          '</tbody></table></div>'
      );
    }
    // local history: decision score and style over the games opened here
    var dec = loc.filter(function (g) {
      return g.pl[P.uid].dec != null;
    });
    h.push('<h3 class="rph">Games opened in this window</h3>');
    if (!loc.length)
      h.push(
        '<p class="sub">None yet. Each finished game you open with 18xx-JNNstats is remembered here (in this browser only): place, decision score and style.</p>'
      );
    else {
      var avgDec = dec.length
        ? Math.round(
            dec.reduce(function (a, g) {
              return a + g.pl[P.uid].dec;
            }, 0) / dec.length
          )
        : null;
      var sv = {};
      STY_AX.forEach(function (a) {
        sv[a[0]] =
          loc.reduce(function (s2, g) {
            return s2 + ((g.pl[P.uid].sty || {})[a[0]] || 0);
          }, 0) / loc.length;
      });
      h.push(
        '<p class="sub">' +
          loc.length +
          ' game' +
          (loc.length === 1 ? '' : 's') +
          (avgDec != null ? ', average decision score <b>' + avgDec + '</b>' : '') +
          ', usual style: <b>' +
          esc(styleLabel(sv)) +
          '</b>.</p>' +
          (dec.length > 1 ? '<div class="chart" id="c-crdec"></div>' : '') +
          '<div class="chart" id="c-crsty"></div>'
      );
      ST.crModel = {
        dec: dec.map(function (g) {
          return { t: g.t, v: g.pl[P.uid].dec, p: g.pl[P.uid].place, n: g.n };
        }),
        sty: sv,
        name: who
      };
    }
    h.push('</section>');
    return h.join('');
  }
  // ---------- What-if lines and the what-if sandbox ----------
  // 32 What-if lines: simple counterfactuals worked out from the log, without replaying
  function whatIfModel(d, who) {
    var V = d.valueHistory,
      A = d.analysis || {},
      k = d.players
        .map(function (p) {
          return p.name;
        })
        .indexOf(who);
    if (!V || k < 0) return null;
    var L = V.labels,
      pIdx = {};
    (d.prices.series || []).forEach(function (s2) {
      pIdx[s2.name] = s2.values;
    });
    var priceAt = function (cn, i) {
      var arr = pIdx[cn];
      if (!arr) return null;
      var li = d.prices.labels.indexOf(L[i]);
      for (var j = li; j >= 0; j--) if (arr[j] != null) return arr[j];
      return null;
    };
    var at = function (lbl) {
      return L.indexOf(shortRound(lbl));
    };
    var sales = (A.sales || []).filter(function (x) {
        return x.who === who;
      }),
      wh = (A.withholds || []).filter(function (x) {
        return x.gets && x.gets[who];
      });
    var keep = V.series[k].map(function (v, i) {
      if (v == null) return null;
      var add = 0;
      sales.forEach(function (x) {
        var si = at(x.round);
        if (si >= 0 && si <= i) {
          var pr = priceAt(x.corp, i);
          add += x.n * ((pr == null ? 0 : pr) - x.per);
        }
      });
      return Math.round(v + add);
    });
    var pay = V.series[k].map(function (v, i) {
      if (v == null) return null;
      var add = 0;
      wh.forEach(function (x) {
        var wi = L.indexOf(x.label);
        if (wi >= 0 && wi <= i) add += x.gets[who];
      });
      return Math.round(v + add);
    });
    return {
      labels: L,
      actual: V.series[k],
      keep: sales.length ? keep : null,
      pay: wh.length ? pay : null,
      sales: sales,
      wh: wh
    };
  }
  // What-if lines: a player's value had they kept the shares they sold, or had their withholds paid out
  function whatIfCard(d, me) {
    if (!d.analysis || !d.valueHistory) return '';
    var who =
      ST.wiWho &&
      d.players.some(function (p) {
        return p.name === ST.wiWho;
      })
        ? ST.wiWho
        : me ||
          d.players.slice().sort(function (a, b) {
            return b.value - a.value;
          })[0].name;
    var M = whatIfModel(d, who);
    if (!M) return '';
    var m = d.money,
      last = function (arr) {
        for (var i = arr.length - 1; i >= 0; i--) if (arr[i] != null) return arr[i];
        return null;
      },
      a = last(M.actual),
      lines = [];
    if (M.keep)
      lines.push(
        'had kept the ' +
          M.sales.reduce(function (s2, x) {
            return s2 + x.n;
          }, 0) +
          ' shares they sold: <b>' +
          esc(m(last(M.keep))) +
          '</b> (' +
          (last(M.keep) >= a ? '+' : '−') +
          esc(m(Math.abs(last(M.keep) - a))) +
          ')'
      );
    if (M.pay)
      lines.push(
        'had received the dividends of the ' +
          M.wh.length +
          ' withhold' +
          (M.wh.length === 1 ? '' : 's') +
          ' they held shares in: <b>' +
          esc(m(last(M.pay))) +
          '</b> (+' +
          esc(m(last(M.pay) - a)) +
          ')'
      );
    ST.wiModel = M;
    ST.wiName = who;
    return (
      '<section class="card wide"><h2>What-if lines</h2><p class="sub">Two simple what-ifs for one player, worked out from the log without replaying the game: the shares they sold kept at the market price, and the dividends lost to withholds paid out. They ignore knock-on effects (prices, train money, other players\' choices). <select id="wi-who">' +
      d.players
        .map(function (p) {
          return '<option' + (p.name === who ? ' selected' : '') + '>' + esc(p.name) + '</option>';
        })
        .join('') +
      '</select></p>' +
      (lines.length
        ? '<p class="sub">Actual ' +
          (d.finished ? 'final' : 'current') +
          ' value <b>' +
          esc(m(a)) +
          '</b>. If ' +
          esc(who) +
          ' ' +
          lines.join('; or if they ') +
          '. The chart shows how far above (or below) the real value each what-if would have been, round by round.</p><div class="chart" id="c-whatif"></div>'
        : '<p class="sub">' +
          esc(who) +
          ' never sold shares and never lost dividends to a withhold, so there is nothing to draw.</p>') +
      '</section>'
    );
  }
  function ecWhatIf(w, el, d, pal, dark, m) {
    var M = ST.wiModel,
      C = ecInk(dark),
      ch = ecInit(w, el, 260),
      dif = function (arr) {
        return arr.map(function (v, i) {
          return v == null || M.actual[i] == null ? null : v - M.actual[i];
        });
      };
    var ser = [
      {
        name: 'Real game',
        type: 'line',
        data: M.actual.map(function (v) {
          return v == null ? null : 0;
        }),
        symbol: 'none',
        lineStyle: { width: 2, color: C.mut },
        itemStyle: { color: C.mut }
      }
    ];
    if (M.keep)
      ser.push({
        name: 'Kept the shares sold',
        type: 'line',
        data: dif(M.keep),
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { width: 2.6, color: '#2e9e5b' },
        itemStyle: { color: '#2e9e5b' },
        areaStyle: { color: 'rgba(46,158,91,.12)' }
      });
    if (M.pay)
      ser.push({
        name: 'Withholds paid out',
        type: 'line',
        data: dif(M.pay),
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { width: 2.6, type: 'dashed', color: '#a463d6' },
        itemStyle: { color: '#a463d6' }
      });
    ch.setOption({
      animationDuration: 400,
      textStyle: { fontFamily: 'inherit' },
      legend: { top: 0, textStyle: { color: C.ink, fontSize: 11.5 } },
      grid: { left: 60, right: 16, top: 30, bottom: 28 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: C.surf,
        borderColor: C.grid,
        textStyle: { color: C.ink, fontSize: 12 },
        valueFormatter: function (v) {
          return v == null ? '' : (v > 0 ? '+' : v < 0 ? '−' : '') + m(Math.abs(v));
        }
      },
      xAxis: {
        type: 'category',
        data: M.labels,
        boundaryGap: false,
        axisLabel: { color: C.mut, fontSize: 10.5, hideOverlap: true },
        axisLine: { lineStyle: { color: C.grid } }
      },
      yAxis: {
        type: 'value',
        axisLabel: {
          color: C.mut,
          formatter: function (v) {
            return (v > 0 ? '+' : v < 0 ? '−' : '') + m(Math.abs(v));
          }
        },
        splitLine: { lineStyle: { color: C.grid } }
      },
      series: ser
    });
  }
  // 5 What-if sandbox: change one decision and let the rules engine replay the rest of the game
  // The moves that count after undo and redo, worked out by the rules engine itself (the same way the site loads a game)
  function effectiveActions(raw) {
    try {
      var fr = Opal.Engine.Game.Base.$filtered_actions(Opal.JSON.$parse(JSON.stringify(raw.actions || []))),
        keep = {};
      (fr[0] || []).forEach(function (a) {
        if (a != null && a !== Opal.nil) keep[Number(a['$[]']('id'))] = 1;
      });
      return (raw.actions || []).filter(function (a) {
        return keep[a.id];
      });
    } catch (eF) {
      return effectiveActionsSimple(raw);
    }
  }
  // the moves that count after undo and redo, in order
  function effectiveActionsSimple(raw) {
    var st = [],
      redo = [];
    (raw.actions || []).forEach(function (a) {
      if (a.type === 'undo') {
        if (a.action_id != null) {
          while (st.length && st[st.length - 1].id > a.action_id) redo.push(st.pop());
        } else if (st.length) redo.push(st.pop());
      } else if (a.type === 'redo') {
        if (redo.length) st.push(redo.pop());
      } else {
        st.push(a);
        redo = [];
      }
    });
    return st;
  }
  // What-if sandbox: one player's decisions that can be changed (payouts, sales, buys)
  function sbDecisions(d, raw, who) {
    var pid = null;
    (raw.players || []).forEach(function (p) {
      if (p.name === who) pid = p.id;
    });
    var corps = {};
    d.corps.forEach(function (c) {
      if (c.president === who) corps[c.name] = 1;
    });
    var P = presAt(d),
      roundOf = {},
      lineOf = {};
    if (d.gameLog)
      d.gameLog.rounds.forEach(function (r) {
        r.lines.forEach(function (ln) {
          if (ln.id > 0) {
            roundOf[ln.id] = shortRound(r.label);
            if (!lineOf[ln.id] && !ln.head) lineOf[ln.id] = ln.msg;
          }
        });
      });
    var E = effectiveActions(raw),
      out = [];
    E.forEach(function (a, i) {
      var mine =
        (a.entity_type === 'player' && a.entity === pid) ||
        (a.entity_type !== 'player' && P.get && P.get(a.entity, roundOf[a.id]) === who);
      if (!mine) return;
      if (
        ['dividend', 'sell_shares', 'buy_shares', 'buy_train', 'par', 'place_token', 'lay_tile', 'bid'].indexOf(
          a.type
        ) < 0
      )
        return;
      out.push({
        i: i,
        id: a.id,
        type: a.type,
        a: a,
        round: roundOf[a.id] || '',
        text: lineOf[a.id] || a.entity + ' ' + a.type.replace(/_/g, ' ') + (a.kind ? ' (' + a.kind + ')' : '')
      });
    });
    return out;
  }
  // replay the game with one decision changed and every other move kept, and report how it ends
  function sbRun(raw, eff, idx, change) {
    return new Promise(function (resolve) {
      setTimeout(function () {
        var res = { steps: 0, total: eff.length - idx - 1 };
        try {
          var j = {};
          Object.keys(raw).forEach(function (k) {
            if (k !== 'actions') j[k] = raw[k];
          });
          j.actions = eff.slice(0, idx);
          j.status = 'active';
          delete j.result;
          var g = Opal.Engine.Game.$load(Opal.JSON.$parse(JSON.stringify(j)));
          var j2 = {};
          Object.keys(raw).forEach(function (k) {
            if (k !== 'actions') j2[k] = raw[k];
          });
          var actual = function (n) {
            j2.actions = eff.slice(0, n);
            j2.status = 'active';
            delete j2.result;
            return Opal.Engine.Game.$load(Opal.JSON.$parse(JSON.stringify(j2)));
          };
          var apply = function (a) {
            var r = g.$process_action(Opal.JSON.$parse(JSON.stringify(a)));
            if (!nil(call(g, 'exception'))) throw new Error(s(call(g, 'exception')));
            if (r !== g && r) g = r;
          };
          if (change.drop) {
            /* the decision is simply not taken */
          } else apply(change.action);
          var k = idx + 1;
          for (; k < eff.length; k++) {
            var a = eff[k];
            if (a.type === 'message') {
              res.steps++;
              continue;
            }
            try {
              apply(a);
              res.steps++;
            } catch (eA) {
              var en = a.entity;
              if (a.entity_type === 'player')
                (raw.players || []).forEach(function (pp) {
                  if (pp.id === a.entity) en = pp.name;
                });
              res.stop = {
                id: a.id,
                type: a.type,
                entity: en,
                msg: String((eA && eA.message) || eA)
                  .replace(/^.*?Error:?\s*/, '')
                  .replace(/ at \d+$/, '')
                  .slice(0, 240)
              };
              break;
            }
          }
          res.at = k;
          var ga = actual(Math.min(k, eff.length));
          var vals = function (gg) {
            var o = {};
            gg.$players().forEach(function (p) {
              o[s(p.$name())] = num(call(gg, 'player_value', p));
            });
            return o;
          };
          var prices = function (gg) {
            var o = {};
            gg.$corporations().forEach(function (c) {
              var sp = call(c, 'share_price');
              if (sp) o[s(c.$name())] = num(call(sp, 'price'));
            });
            return o;
          };
          res.wi = vals(g);
          res.act = vals(ga);
          res.wiP = prices(g);
          res.actP = prices(ga);
          try {
            res.round = s(call(call(g, 'round'), 'name') || '') + ' ' + s(call(g, 'turn') || '');
          } catch (eR) {}
        } catch (e) {
          res.err = String((e && e.message) || e).slice(0, 240);
        }
        resolve(res);
      }, 30);
    });
  }
  function sandboxCard(d, me) {
    var raw = ST.game && ST.game.raw;
    if (!raw || !raw.actions) return '';
    var who =
      ST.sbWho &&
      d.players.some(function (p) {
        return p.name === ST.sbWho;
      })
        ? ST.sbWho
        : me ||
          d.players.slice().sort(function (a, b) {
            return b.value - a.value;
          })[0].name;
    var D = sbDecisions(d, raw, who);
    ST.sbD = D;
    var sel =
        ST.sbSel != null &&
        D.some(function (x) {
          return x.i === ST.sbSel;
        })
          ? ST.sbSel
          : D.length
            ? D[D.length - 1].i
            : null,
      cur = D.filter(function (x) {
        return x.i === sel;
      })[0];
    var opts = '';
    if (cur) {
      var ch = [];
      if (cur.type === 'dividend') {
        var kinds = ['payout', 'withhold'];
        if (d.title === '1846' || cur.a.kind === 'half') kinds.push('half');
        kinds
          .filter(function (k) {
            return k !== cur.a.kind;
          })
          .forEach(function (k) {
            ch.push([
              'kind:' + k,
              k === 'half' ? 'pay half instead' : k === 'payout' ? 'pay out instead' : 'withhold instead'
            ]);
          });
      }
      ch.push(['drop', 'do not make this move']);
      opts = ch
        .map(function (c, i) {
          return (
            '<label style="margin-right:12px"><input type="radio" name="sbc" value="' +
            c[0] +
            '"' +
            ((
              ST.sbPick &&
              ch.some(function (q) {
                return q[0] === ST.sbPick;
              })
                ? c[0] === ST.sbPick
                : i === 0
            )
              ? ' checked'
              : '') +
            '> ' +
            esc(c[1]) +
            '</label>'
          );
        })
        .join('');
    }
    var R = ST.sbRes && ST.sbRes.gid === d.id ? ST.sbRes : null,
      m = d.money,
      body = '';
    if (R && R.busy) body = '<p class="sub">Replaying the rest of the game with the change…</p>';
    else if (R && R.err) body = '<p class="sub">The change could not be applied: ' + esc(R.err) + '</p>';
    else if (R) {
      var names = Object.keys(R.wi),
        rows = names
          .map(function (n) {
            return { n: n, a: R.act[n], w: R.wi[n] };
          })
          .sort(function (x, y) {
            return y.w - x.w;
          });
      var stopTxt = R.stop
        ? 'It replayed <b>' +
          R.steps +
          '</b> of the ' +
          R.total +
          ' later moves; then move #' +
          R.stop.id +
          ' (' +
          esc(String(R.stop.entity)) +
          ': ' +
          esc(R.stop.type.replace(/_/g, ' ')) +
          ') was no longer allowed' +
          (R.stop.msg ? ' (' + esc(R.stop.msg) + ')' : '') +
          '. From there the real game and the what-if part ways, so the comparison below is at that moment.'
        : 'All <b>' + R.total + '</b> later moves were still allowed, so the comparison below is at the end.';
      var pc = Object.keys(R.wiP).filter(function (c) {
        return R.actP[c] != null && R.actP[c] !== R.wiP[c];
      });
      body =
        '<p class="sub">What-if: ' +
        esc(R.label) +
        '. ' +
        stopTxt +
        '</p><div class="tw"><table class="tight"><thead><tr><th style="text-align:left">Player</th><th>Real game</th><th>What-if</th><th>Difference</th></tr></thead><tbody>' +
        rows
          .map(function (r) {
            var df = r.w - r.a;
            return (
              '<tr><td style="text-align:left">' +
              (r.n === who ? '<b>' + esc(r.n) + '</b>' : esc(r.n)) +
              '</td><td>' +
              esc(m(r.a)) +
              '</td><td>' +
              esc(m(r.w)) +
              '</td><td style="color:' +
              (df > 0 ? '#2e9e5b' : df < 0 ? '#d9534f' : 'inherit') +
              '">' +
              (df > 0 ? '+' : df < 0 ? '−' : '') +
              esc(m(Math.abs(df))) +
              '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table></div>' +
        (pc.length
          ? '<p class="sub">Share prices that differ: ' +
            pc
              .map(function (c) {
                return esc(c) + ' ' + esc(m(R.actP[c])) + ' → ' + esc(m(R.wiP[c]));
              })
              .join(' · ') +
            '</p>'
          : '');
    }
    return (
      '<section class="card wide"><h2>What-if sandbox</h2><p class="sub">Change one decision and let the 18xx.games rules engine replay everything after it, with every other move kept as it was. When a later move stops being legal the replay stops there, because from that point the game would really have gone differently. Changing a payout usually replays a long way; dropping a move often stops soon, because the next moves assumed it happened. Read only: the game itself is never touched.</p>' +
      '<p class="sub">Player <select id="sb-who">' +
      d.players
        .map(function (p) {
          return '<option' + (p.name === who ? ' selected' : '') + '>' + esc(p.name) + '</option>';
        })
        .join('') +
      '</select> ' +
      (D.length
        ? 'decision <select id="sb-sel" style="max-width:100%">' +
          D.slice()
            .reverse()
            .map(function (x) {
              return (
                '<option value="' +
                x.i +
                '"' +
                (x.i === sel ? ' selected' : '') +
                '>' +
                esc(x.round + ' · ' + x.text) +
                '</option>'
              );
            })
            .join('') +
          '</select>'
        : 'has no decisions to change') +
      '</p>' +
      (cur
        ? '<p class="sub">' + opts + ' <button class="pill" id="sb-run">▶ Replay with the change</button></p>'
        : '') +
      body +
      '</section>'
    );
  }
  // ---------- Live play: watch-outs, threat radar, turn pacing -------------------------------
  function sqw(col) {
    return '<i class="sw" style="background:' + displayColor(col || '#9a9a9a', ST.dark !== false) + '"></i>';
  }
  // a duration in words (45 s, 3 min, 1 h 5 min)
  function dur(ms) {
    var sec = Math.round(ms / 1000);
    if (sec < 60) return sec + ' s';
    var mi = sec / 60;
    if (mi < 60) return Math.round(mi) + ' min';
    var hr = mi / 60;
    if (hr < 24) return (hr < 10 ? hr.toFixed(1) : Math.round(hr)) + ' h';
    var dy = hr / 24;
    return (dy < 10 ? dy.toFixed(1) : Math.round(dy)) + ' days';
  }
  // What the next train purchase does: phase change, which trains rust, who ends up trainless
  function nextBuyEffects(d) {
    var out = { phase: null, rust: [], obs: [] };
    (d.phases || []).forEach(function (p) {
      if (p.status === 'future' && p.inPurchases === 1 && !out.phase) out.phase = p;
    });
    d.corps.forEach(function (c) {
      if (c.closed || !c.rustIn) return;
      var lost = c.rustIn.filter(function (x) {
        return x === 1;
      }).length;
      if (lost) out.rust.push({ c: c, lost: lost, left: c.trains.length - lost });
      var obs = (c.obsIn || []).filter(function (x) {
        return x === 1;
      }).length;
      if (obs) out.obs.push({ c: c, n: obs });
    });
    return out;
  }
  // Companies a president could hand to someone else by selling: another holder has at least the president's certificate
  function dumpRisks(d) {
    var out = [];
    ((d.live && d.live.market) || []).forEach(function (mk) {
      if (!mk.pres) return;
      var c = d.corps.filter(function (x) {
        return x.name === mk.name;
      })[0];
      if (!c || c.closed) return;
      var presCert = 2 * (mk.sharePct || 10);
      d.holdings.rows.forEach(function (r) {
        var cell = r.cells[mk.name];
        if (!cell || r.name === mk.pres.name || cell.pct < presCert) return;
        // the president must end below this holder; the bank pool usually holds at most 50%
        var sell = mk.pres.pct - cell.pct + (mk.sharePct || 10),
          poolNow = (mk.pool || 0) * (mk.sharePct || 10);
        var poolMax = (d.primer && d.primer.poolLimit) || 50,
          turnMax = d.primer && d.primer.turnSellLimit;
        if (sell > mk.pres.pct || poolNow + sell > poolMax || (turnMax && sell > turnMax)) return;
        var bad = c.trainless || (c.buy && (c.buy.kind === 'stuck' || c.buy.kind === 'emergency'));
        out.push({
          corp: mk.name,
          color: mk.color,
          pres: mk.pres.name,
          presPct: mk.pres.pct,
          to: r.name,
          pct: cell.pct,
          sell: sell,
          bad: bad,
          c: c
        });
      });
    });
    return out;
  }
  // Loans, shorts and takeovers: one card for the 1817 family (debt, danger zones, shorts, the M&A history)
  function dealHtml(d, me, dark) {
    var D = d.deal,
      m = d.money,
      h = [];
    var col = {};
    d.corps.forEach(function (c) {
      col[c.name] = c.color;
    });
    var cname = function (n) {
      return sqw(col[n]) + '<b>' + esc(n) + '</b>';
    };
    h.push(
      '<section class="card wide"><h2>Loans, shorts and takeovers</h2><p class="sub">Company debt, how close each company is to the danger zones of the stock market, open short positions, and every takeover so far.</p>'
    );
    // The takeover auction going on right now
    var A = D.ma;
    if (A) {
      var bid = A.high ? A.high.price : A.minBid,
        debt = (A.loans || 0) * D.loanValue,
        shares = A.shares || 10;
      var modeTxt =
        A.mode === 'liquidate'
          ? 'is being <b>liquidated</b>: the bank auctions it to the other companies'
          : A.mode === 'acquisition'
            ? 'is in the <b>acquisition zone</b> and is offered to the other companies'
            : A.offerOnly
              ? 'may be <b>offered for sale</b> by its president'
              : 'is <b>up for sale</b>';
      var pay = '';
      if (bid != null) {
        if (A.mode === 'liquidate') {
          var pool = (A.cash || 0) + bid - debt;
          pay =
            pool >= 0
              ? 'At ' +
                esc(m(bid)) +
                ' each share gets about <b>' +
                esc(m(Math.floor(pool / shares))) +
                "</b> (the bid plus the company's " +
                esc(m(A.cash || 0)) +
                ', less ' +
                esc(m(debt)) +
                ' of loans), and each short pays that.'
              : 'At ' +
                esc(m(bid)) +
                " the bid and the company's cash do not cover its " +
                esc(m(debt)) +
                ' of loans: shareholders get nothing and ' +
                (A.president ? esc(A.president) : 'the president') +
                ' pays the missing <b>' +
                esc(m(-pool)) +
                '</b>.';
        } else
          pay =
            'At ' +
            esc(m(bid)) +
            ' each share gets about <b>' +
            esc(m(Math.floor(bid / shares))) +
            '</b> (the bid ÷ ' +
            shares +
            ' shares), and each short pays that. The buyer takes over its loans.';
      }
      h.push(
        '<div class="dma"><p style="margin:0 0 4px">🔨 ' +
          cname(A.corp) +
          ' ' +
          modeTxt +
          '.</p><p class="sub" style="margin:0 0 4px">It has ' +
          esc(m(A.cash || 0)) +
          ' cash, ' +
          (A.trains.length ? 'trains ' + esc(A.trains.join(', ')) : 'no trains') +
          ', ' +
          (A.loans || 0) +
          ' loan' +
          (A.loans === 1 ? '' : 's') +
          (debt ? ' (' + esc(m(debt)) + ')' : '') +
          ' and ' +
          shares +
          ' shares. ' +
          (A.high
            ? 'Highest bid: <b>' + esc(m(A.high.price)) + '</b> by ' + esc(A.high.who) + '.'
            : A.minBid != null
              ? 'Lowest bid: <b>' + esc(m(A.minBid)) + '</b>.'
              : '') +
          '</p>' +
          (pay ? '<p class="sub" style="margin:0">' + pay + '</p>' : '') +
          (A.queue.length
            ? '<p class="sub" style="margin:4px 0 0">Still to come this round: ' +
              A.queue.map(cname).join(', ') +
              '.</p>'
            : '') +
          '</div>'
      );
    }
    // Company health
    var rows = d.corps.filter(function (c) {
      return !c.closed && c.price != null && c.floated;
    });
    var nextAR = /Acquisition/.test(d.roundLabel) ? 'this' : 'the next';
    if (rows.length && (D.zones || d.loanInfo)) {
      var anyRisk = rows.some(function (c) {
        return c.loans;
      });
      h.push(
        '<h3 class="dh3">Company health</h3><div class="tw"><table class="tight"><thead><tr><th>Corp</th><th>Size</th><th>Price</th>' +
          (D.zones
            ? '<th title="Steps left on the stock market before the acquisition zone">To the M&amp;A zone</th>'
            : '') +
          '<th>Loans</th><th>Interest due</th><th>Treasury</th>' +
          (anyRisk
            ? '<th title="If the company is liquidated, its president pays the loans its cash and the winning bid do not cover">If liquidated, president pays</th>'
            : '') +
          (d.finished ? '' : '<th style="text-align:left">Verdict</th>') +
          '</tr></thead><tbody>'
      );
      rows
        .slice()
        .sort(function (a, b) {
          var x = D.corps[a.name] || {},
            y = D.corps[b.name] || {};
          return (x.toMA == null ? 99 : x.toMA) - (y.toMA == null ? 99 : y.toMA) || a.name.localeCompare(b.name);
        })
        .forEach(function (c) {
          var o = D.corps[c.name] || {},
            debt = c.loans * D.loanValue,
            verdict;
          if (o.zone === 'liquidation')
            verdict =
              '<span class="st-crit">● in the liquidation zone: auctioned by the bank in ' +
              nextAR +
              ' Acquisition round</span>';
          else if (o.zone === 'acquisition')
            verdict =
              '<span class="st-crit">● in the acquisition zone: offered to other companies in ' +
              nextAR +
              ' Acquisition round</span>';
          else if (!d.finished && c.trainless && c.operated && D.zones)
            verdict = '<span class="st-crit">● no train: liquidated if it ends its turn without one</span>';
          else if (!d.finished && c.interestOwed && c.interestOwed > c.cash && !o.paid)
            verdict =
              '<span class="st-warn">◐ cash does not cover the interest due at its next turn: it must earn or borrow it, or go into liquidation</span>';
          else if (o.toMA === 1)
            verdict =
              '<span class="st-warn">◐ one step from the zone: one more loan or a withheld dividend puts it there</span>';
          else if (o.toMA != null && o.toMA <= 3)
            verdict = '<span class="st-warn">◔ ' + o.toMA + ' steps from the zone</span>';
          else verdict = '<span class="st-good">✓ safe for now</span>';
          h.push(
            '<tr data-corp="' +
              esc(c.name) +
              '"' +
              (me && c.president === me ? ' class="merow"' : '') +
              '><td>' +
              cname(c.name) +
              '</td><td>' +
              esc(/^\d+$/.test(o.size || '') ? o.size + ' shares' : o.size || c.totalShares + ' shares') +
              '</td><td>' +
              esc(m(c.price)) +
              '</td>' +
              (D.zones
                ? '<td>' + (o.toMA == null ? '—' : o.toMA === 0 ? '<b class="st-crit">in it</b>' : o.toMA) + '</td>'
                : '') +
              '<td>' +
              (c.loans ? c.loans + (c.maxLoans ? '/' + c.maxLoans : '') : '—') +
              '</td><td>' +
              (c.interestOwed ? esc(m(c.interestOwed)) : '—') +
              '</td><td>' +
              esc(m(c.cash)) +
              '</td>' +
              (anyRisk
                ? '<td>' +
                  (debt > c.cash
                    ? esc(m(debt - c.cash)) + ' <small style="color:var(--text-muted)">less the bid</small>'
                    : '—') +
                  '</td>'
                : '') +
              (d.finished
                ? ''
                : '<td style="text-align:left;white-space:normal;min-width:180px">' + verdict + '</td>') +
              '</tr>'
          );
        });
      h.push('</tbody></table></div>');
      if (D.zones)
        h.push(
          '<p class="sub" style="margin:6px 0 0">Each loan taken, each withheld or zero dividend and each share left in the bank pool at the end of a stock round moves a price one step left; each loan repaid moves it one step right. In the acquisition zone a company is offered to the other companies in the next Acquisition round; in the liquidation zone the bank auctions it, and its president pays any loans that its cash and the winning bid do not cover.</p>'
        );
    }
    // Interest
    var LI = d.loanInfo;
    if (LI) {
      h.push(
        '<h3 class="dh3">Interest</h3><p class="sub" style="margin:0">' +
          LI.total +
          ' loan' +
          (LI.total === 1 ? '' : 's') +
          ' outstanding' +
          (LI.value ? ' at ' + esc(m(LI.value)) + ' each' : '') +
          '. Interest rate <b>' +
          LI.rate +
          '%</b>' +
          (LI.future != null && LI.future !== LI.rate
            ? ' now, <b>' + LI.future + '%</b> from the next operating round'
            : '') +
          '. Interest due next operating round: <b>' +
          esc(m(LI.owed)) +
          '</b>.</p>'
      );
      if (LI.change && LI.change.length)
        h.push(
          '<ul class="notes">' +
            LI.change
              .map(function (x) {
                return '<li>' + esc(x.text) + ': <b>' + x.rate + '%</b></li>';
              })
              .join('') +
            '</ul>'
        );
    }
    h.push('<!--debtchart-->');
    // Shorts
    if (D.shortsOk) {
      h.push('<h3 class="dh3">Short positions</h3>');
      if (D.shorts.length) {
        h.push(
          '<div class="tw"><table class="tight"><thead><tr><th>Player</th><th>Corp</th><th>Open</th><th title="Average price the open shorts were sold at">Opened at</th><th>Price now</th><th title="Opened at minus price now, for the open shorts">Gain from price</th><th title="Dividends this player has paid on shorts of this company, during the whole game">Dividends paid</th><th>Net so far</th></tr></thead><tbody>'
        );
        D.shorts
          .slice()
          .sort(function (a, b) {
            return a.player.localeCompare(b.player) || a.corp.localeCompare(b.corp);
          })
          .forEach(function (x) {
            var net = x.paper != null ? x.paper - x.div : null;
            h.push(
              '<tr' +
                (me && x.player === me ? ' class="merow"' : '') +
                '><td>' +
                esc(x.player) +
                '</td><td>' +
                cname(x.corp) +
                '</td><td>' +
                x.n +
                ' × ' +
                x.pct / x.n +
                '%</td><td>' +
                (x.avg != null
                  ? esc(m(Math.round(x.avg))) +
                    (x.known < x.n
                      ? ' <small style="color:var(--text-muted)">(' + x.known + ' of ' + x.n + ' known)</small>'
                      : '')
                  : '—') +
                '</td><td>' +
                (x.price != null ? esc(m(x.price)) : '—') +
                '</td>' +
                '<td>' +
                (x.paper != null
                  ? '<span class="' +
                    (x.paper >= 0 ? 'st-good' : 'st-crit') +
                    '">' +
                    (x.paper >= 0 ? '+' : '−') +
                    esc(m(Math.abs(Math.round(x.paper)))) +
                    '</span>'
                  : '—') +
                '</td><td>' +
                (x.div ? '−' + esc(m(x.div)) : '—') +
                '</td><td>' +
                (net != null
                  ? '<b class="' +
                    (net >= 0 ? 'st-good' : 'st-crit') +
                    '">' +
                    (net >= 0 ? '+' : '−') +
                    esc(m(Math.abs(Math.round(net)))) +
                    '</b>'
                  : '—') +
                '</td></tr>'
            );
          });
        h.push('</tbody></table></div>');
      } else
        h.push(
          '<p class="sub" style="margin:0">No open short positions' +
            (d.finished ? ' at the end.' : ' right now.') +
            '</p>'
        );
      var dn = Object.keys(D.shortDone).filter(function (p) {
        return D.shortDone[p].n;
      });
      if (dn.length)
        h.push(
          '<p class="sub" style="margin:6px 0 0">Closed shorts (bought back, settled in a takeover, or carried into the surviving company of a merger at the merger price), gain from price only: ' +
            dn
              .map(function (p) {
                var z = D.shortDone[p];
                return (
                  esc(p) +
                  ' ' +
                  z.n +
                  ' closed, <span class="' +
                  (z.gain >= 0 ? 'st-good' : 'st-crit') +
                  '">' +
                  (z.gain >= 0 ? '+' : '−') +
                  esc(m(Math.abs(Math.round(z.gain)))) +
                  '</span>'
                );
              })
              .join(' · ') +
            '.</p>'
        );
      var dp = Object.keys(D.divPaid || {});
      if (dp.length)
        h.push(
          '<p class="sub" style="margin:4px 0 0">Dividends paid on shorts over the game: ' +
            dp
              .map(function (p) {
                return esc(p) + ' ' + esc(m(D.divPaid[p]));
              })
              .join(' · ') +
            '.</p>'
        );
      h.push(
        '<p class="sub" style="margin:4px 0 0">A short sells a share you do not own: you get its price now, pay its dividends while it is open, and gain if the price falls before you buy it back. Buying a share of that company closes one short. In a takeover every short is settled at the price paid per share.</p>'
      );
    }
    // Takeover history
    var ev = D.events.filter(function (e) {
      return e.kind !== 'offered';
    });
    if (ev.length) {
      h.push(
        '<h3 class="dh3">Mergers, conversions and takeovers</h3><div class="tw"><table class="tight"><thead><tr><th>Round</th><th style="text-align:left">What happened</th></tr></thead><tbody>'
      );
      ev.slice()
        .reverse()
        .forEach(function (e) {
          var txt;
          if (e.kind === 'acquired')
            txt =
              cname(e.by) +
              ' bought ' +
              cname(e.corp) +
              (e.price != null ? ' for <b>' + esc(m(e.price)) + '</b>' : '') +
              (e.who ? ' (' + esc(e.who) + "'s bid)" : '');
          else if (e.kind === 'merged') txt = cname(e.corp) + ' merged into ' + cname(e.by) + ' at ' + esc(m(e.price));
          else if (e.kind === 'converted') txt = cname(e.corp) + ' grew from ' + e.from + ' to ' + e.to + ' shares';
          else if (e.kind === 'liquidated')
            txt = cname(e.corp) + ' went into <span class="st-crit">liquidation</span>: ' + esc(e.why);
          else txt = 'No company bought ' + cname(e.corp) + ': the bank closed it';
          if (e.perShare != null) txt += '; shareholders got ' + esc(m(e.perShare)) + ' a share';
          if (e.debtBy) txt += '; ' + esc(e.debtBy) + ' paid ' + esc(m(e.debt)) + ' of its loans';
          h.push(
            '<tr><td style="white-space:nowrap">' +
              esc(e.round || '') +
              '</td><td style="text-align:left;white-space:normal">' +
              txt +
              '.</td></tr>'
          );
        });
      h.push('</tbody></table></div>');
    }
    h.push('</section>');
    return h.join('');
  }
  // Watch-outs: things that are easy to miss right now, yours first
  function watchOuts(d, me, m) {
    if (d.finished || !d.live) return '';
    var items = [],
      add = function (lvl, html) {
        items.push({ lvl: lvl, html: html });
      };
    var nb = nextBuyEffects(d),
      nt = d.nextTrain;
    var mine = function (c) {
      return me && c.president === me;
    };
    if (nt && (nb.phase || nb.rust.length || nb.obs.length)) {
      var mineHit = nb.rust.filter(function (x) {
          return mine(x.c);
        }),
        mineObs = nb.obs.filter(function (x) {
          return mine(x.c);
        });
      var txt =
        'The next train bought (<b>' +
        esc(nt.name) +
        '</b>, ' +
        esc(m(nt.price)) +
        ')' +
        (nb.phase ? ' starts phase <b>' + esc(nb.phase.name) + '</b>' : '') +
        (nb.rust.length
          ? (nb.phase ? ' and' : '') +
            ' rusts trains of ' +
            nb.rust
              .map(function (x) {
                return (
                  sqw(x.c.color) +
                  '<b>' +
                  esc(x.c.name) +
                  '</b>' +
                  (x.left === 0
                    ? ' <span class="st-crit">(left without trains' +
                      (d.noEbuy && d.deal && d.deal.zones ? ': liquidated unless it buys one' : '') +
                      ')</span>'
                    : '')
                );
              })
              .join(', ')
          : '') +
        (nb.obs.length
          ? (nb.phase || nb.rust.length
              ? "; it also makes trains obsolete (they leave at a later point under this title's rules) for "
              : ' makes trains obsolete for ') +
            nb.obs
              .map(function (x) {
                return sqw(x.c.color) + '<b>' + esc(x.c.name) + '</b> (' + x.n + ')';
              })
              .join(', ')
          : '') +
        '.';
      add(
        mineHit.some(function (x) {
          return x.left === 0;
        })
          ? 3
          : mineHit.length || mineObs.length
            ? 2
            : 1,
        txt
      );
    }
    d.corps.forEach(function (c) {
      if (c.closed || !c.buy) return;
      if (c.buy.kind === 'stuck')
        add(
          mine(c) ? 3 : 1,
          sqw(c.color) +
            '<b>' +
            esc(c.name) +
            '</b> has no train and its president ' +
            esc(c.president) +
            ' cannot pay for one either (' +
            esc(m(c.buy.shortAfter)) +
            ' short): shares may have to be sold, or bankruptcy.'
        );
      else if (c.buy.kind === 'emergency' && mine(c))
        add(
          2,
          sqw(c.color) +
            '<b>' +
            esc(c.name) +
            '</b> has no train: you will have to pay ' +
            esc(m(c.buy.add)) +
            ' from your own cash for one.'
        );
    });
    var meP = me
      ? d.players.filter(function (p) {
          return p.name === me;
        })[0]
      : null;
    if (meP && meP.certLimit) {
      if (meP.certs > meP.certLimit)
        add(
          3,
          'You are <b>over the certificate limit</b> (' +
            meP.certs +
            '/' +
            meP.certLimit +
            '): you will have to sell down.'
        );
      else if (meP.certs === meP.certLimit)
        add(
          2,
          'You are <b>at the certificate limit</b> (' +
            meP.certs +
            '/' +
            meP.certLimit +
            '): you cannot buy more certificates.'
        );
      else if (meP.certs === meP.certLimit - 1)
        add(1, 'One certificate left before the limit (' + meP.certs + '/' + meP.certLimit + ').');
    }
    (d.live.market || []).forEach(function (mk) {
      if (me && mk.pres && mk.pres.name === me && mk.canTake && mk.chal)
        add(
          2,
          '<b>' +
            esc(mk.chal.name) +
            '</b> can take ' +
            sqw(mk.color) +
            '<b>' +
            esc(mk.name) +
            '</b> from you by buying ' +
            mk.need +
            ' share' +
            (mk.need === 1 ? '' : 's') +
            ' (' +
            (mk.ipo + mk.pool) +
            ' available).'
        );
    });
    dumpRisks(d).forEach(function (x) {
      if (me && x.to === me)
        add(
          x.bad ? 3 : 1,
          esc(x.pres) +
            ' could hand you ' +
            sqw(x.color) +
            '<b>' +
            esc(x.corp) +
            '</b> by selling ' +
            x.sell +
            '% in a stock round (you hold ' +
            x.pct +
            '%, they hold ' +
            x.presPct +
            '%)' +
            (x.bad ? ' <span class="st-crit">and it has no money for a train</span>' : '') +
            '.'
        );
    });
    // 1817 family: train export, the danger zones, interest, liquidation, shorts
    if (d.exportsTrain && d.live.isOR && nt)
      add(
        nb.phase || nb.rust.length ? 2 : 1,
        'At the end of this operating round the next train (<b>' +
          esc(nt.name) +
          '</b>) is <b>exported</b> even if nobody buys it' +
          (nb.phase || nb.rust.length
            ? ', with the same effects as buying it' +
              (nb.phase ? ': phase <b>' + esc(nb.phase.name) + '</b> starts' : '') +
              (nb.rust.length ? (nb.phase ? ' and' : ':') + ' trains rust' : '')
            : '') +
          '.'
      );
    var DL = d.deal;
    if (DL) {
      d.corps.forEach(function (c) {
        if (c.closed || c.price == null || !c.floated) return;
        var o = DL.corps[c.name] || {},
          debt = c.loans * DL.loanValue,
          my = mine(c);
        if (o.zone === 'liquidation')
          add(
            my ? 3 : 1,
            sqw(c.color) +
              '<b>' +
              esc(c.name) +
              '</b> is in the <b>liquidation zone</b>: the bank auctions it in ' +
              (/Acquisition/.test(d.roundLabel) ? 'this' : 'the next') +
              ' Acquisition round' +
              (debt > c.cash
                ? '; ' +
                  (my ? 'you' : esc(c.president)) +
                  ' must pay up to ' +
                  esc(m(debt - c.cash)) +
                  ' of its loans that the bid does not cover'
                : '') +
              '.'
          );
        else if (o.zone === 'acquisition')
          add(
            my ? 2 : 1,
            sqw(c.color) +
              '<b>' +
              esc(c.name) +
              '</b> is in the <b>acquisition zone</b>: other companies may buy it in ' +
              (/Acquisition/.test(d.roundLabel) ? 'this' : 'the next') +
              ' Acquisition round.'
          );
        else if (my && o.toMA === 1)
          add(
            2,
            sqw(c.color) +
              '<b>' +
              esc(c.name) +
              '</b> is one step from the acquisition zone: one more loan or a withheld dividend puts it there.'
          );
        if (DL.zones && my && d.live.isOR && c.trainless && c.operated)
          add(
            3,
            sqw(c.color) +
              '<b>' +
              esc(c.name) +
              '</b> has no train: if it ends its turn without one it is <b>liquidated</b>.'
          );
        if (my && c.interestOwed && c.interestOwed > c.cash && !o.paid)
          add(
            2,
            sqw(c.color) +
              '<b>' +
              esc(c.name) +
              '</b> owes ' +
              esc(m(c.interestOwed)) +
              ' interest and has ' +
              esc(m(c.cash)) +
              ': if it still cannot pay after running and buying trains, it goes into liquidation and you pay the interest.'
          );
      });
      (DL.shorts || []).forEach(function (x) {
        if (!me || x.player !== me || x.paper == null) return;
        var net = x.paper - x.div;
        add(
          net < 0 ? 2 : 1,
          'Your short on ' +
            sqw(
              (
                d.corps.filter(function (c) {
                  return c.name === x.corp;
                })[0] || {}
              ).color
            ) +
            '<b>' +
            esc(x.corp) +
            '</b> (' +
            x.n +
            ' × ' +
            x.pct / x.n +
            '%): opened at about ' +
            esc(m(Math.round(x.avg))) +
            ', now ' +
            esc(m(x.price)) +
            ', ' +
            (net >= 0 ? '<span class="st-good">+' : '<span class="st-crit">−') +
            esc(m(Math.abs(Math.round(net)))) +
            '</span> so far after dividends paid.'
        );
      });
      if (DL.ma)
        add(
          1,
          '🔨 ' +
            sqw(DL.ma.color) +
            '<b>' +
            esc(DL.ma.corp) +
            '</b> is up for sale now: see <b>Loans, shorts and takeovers</b> for what each share would get.'
        );
    }
    var en = d.live.end;
    if (en && !en.triggered && en.bankORs != null && en.bankORs <= 2)
      add(
        en.bankORs <= 1 ? 2 : 1,
        'The bank is likely to break in about <b>' + en.bankORs.toFixed(1) + ' ORs</b> at this pace.'
      );
    if (!items.length) return '';
    items.sort(function (a, b) {
      return b.lvl - a.lvl;
    });
    var cls = ['', 'wo1', 'wo2', 'wo3'];
    return (
      '<section class="card wide"><h2>Watch-outs</h2><p class="sub">Things that are easy to miss right now' +
      (me ? ', for you first' : '; pick your name under <b>I am</b> for personal ones') +
      '.</p><ul class="wo">' +
      items
        .slice(0, 6)
        .map(function (it) {
          return '<li class="' + cls[it.lvl] + '">' + it.html + '</li>';
        })
        .join('') +
      '</ul>' +
      (items.length > 6
        ? '<p class="sub" style="margin:4px 0 0">+' + (items.length - 6) + ' more in Threat radar</p>'
        : '') +
      '</section>'
    );
  }
  // Threat radar: what the other players can do to the board and to you next
  function threatRadar(d, me, m) {
    if (d.finished || !d.live) return '';
    var h = [],
      nt = d.nextTrain,
      nb = nextBuyEffects(d),
      open = d.corps.filter(function (c) {
        return !c.closed && c.price != null;
      });
    var who = function (n) {
      return me && n === me ? '<span class="mename">' + esc(n) + '</span>' : esc(n);
    };
    if (nt) {
      var can = open
        .filter(function (c) {
          return c.cash >= nt.price;
        })
        .sort(function (a, b) {
          return b.cash - a.cash;
        });
      h.push(
        '<h3 class="rh">Next train: ' +
          esc(nt.name) +
          ' · ' +
          esc(m(nt.price)) +
          '</h3><p>' +
          (can.length
            ? 'Can buy it from the treasury now: ' +
              can
                .map(function (c) {
                  return sqw(c.color) + '<b>' + esc(c.name) + '</b> ' + esc(m(c.cash)) + ' (' + who(c.president) + ')';
                })
                .join(', ')
            : 'No company has the cash for it in its treasury right now.') +
          '</p>'
      );
      if (nb.phase || nb.rust.length || nb.obs.length)
        h.push(
          '<p>Buying it ' +
            (nb.phase ? 'starts phase <b>' + esc(nb.phase.name) + '</b>' : '') +
            (nb.rust.length
              ? (nb.phase ? ' and ' : '') +
                'rusts: ' +
                nb.rust
                  .map(function (x) {
                    return (
                      sqw(x.c.color) +
                      '<b>' +
                      esc(x.c.name) +
                      '</b> loses ' +
                      x.lost +
                      ' of ' +
                      x.c.trains.length +
                      (x.left === 0 ? ' <span class="st-crit">→ no trains</span>' : '')
                    );
                  })
                  .join(', ')
              : '') +
            (nb.obs.length
              ? (nb.phase || nb.rust.length ? '; ' : '') +
                'makes obsolete: ' +
                nb.obs
                  .map(function (x) {
                    return sqw(x.c.color) + '<b>' + esc(x.c.name) + '</b> ' + x.n;
                  })
                  .join(', ')
              : '') +
            '.</p>'
        );
    }
    // rust ahead, by number of purchases
    var by = {};
    (d.risk || []).forEach(function (r) {
      (by[r.inPurchases] = by[r.inPurchases] || []).push(r);
    });
    var ks = Object.keys(by)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      })
      .slice(0, 4);
    if (ks.length) {
      var col = {};
      d.corps.forEach(function (c) {
        col[c.name] = c.color;
      });
      h.push(
        '<h3 class="rh">Rust ahead</h3><div class="tw"><table class="tight"><thead><tr><th>When</th><th style="text-align:left">Companies losing trains</th></tr></thead><tbody>' +
          ks
            .map(function (k) {
              return (
                '<tr><td>' +
                (k === 1 ? 'next buy' : 'in ' + k + ' buys') +
                '</td><td style="text-align:left;white-space:normal">' +
                by[k]
                  .map(function (r) {
                    return (
                      sqw(col[r.corp]) +
                      '<b>' +
                      esc(r.corp) +
                      '</b> ' +
                      r.count +
                      ' of ' +
                      r.ofTotal +
                      (r.count === r.ofTotal ? ' <span class="st-crit">all</span>' : '')
                    );
                  })
                  .join(', ') +
                '</td></tr>'
              );
            })
            .join('') +
          '</tbody></table></div>'
      );
    }
    // presidencies in play
    var takes = (d.live.market || []).filter(function (mk) {
      return mk.canTake && mk.chal && mk.pres;
    });
    if (takes.length)
      h.push(
        '<h3 class="rh">Presidencies in play</h3><ul class="wo">' +
          takes
            .map(function (mk) {
              return (
                '<li>' +
                who(mk.chal.name) +
                ' can take ' +
                sqw(mk.color) +
                '<b>' +
                esc(mk.name) +
                '</b> from ' +
                who(mk.pres.name) +
                ' by buying ' +
                mk.need +
                ' share' +
                (mk.need === 1 ? '' : 's') +
                ' (' +
                mk.chal.pct +
                '% vs ' +
                mk.pres.pct +
                '%, ' +
                (mk.ipo + mk.pool) +
                ' available)</li>'
              );
            })
            .join('') +
          '</ul>'
      );
    // dump danger
    var dr = dumpRisks(d);
    if (dr.length)
      h.push(
        '<h3 class="rh">Who could be handed a company</h3><p class="sub" style="margin:0 0 4px">In a stock round a president can sell enough to pass the company to another player holding at least the president\'s certificate (assuming the usual 50% limit on shares in the bank pool).</p><ul class="wo">' +
          dr
            .sort(function (a, b) {
              return (b.bad ? 1 : 0) - (a.bad ? 1 : 0);
            })
            .map(function (x) {
              return (
                '<li class="' +
                (x.bad ? 'wo2' : '') +
                '">' +
                sqw(x.color) +
                '<b>' +
                esc(x.corp) +
                '</b>: ' +
                who(x.pres) +
                ' (' +
                x.presPct +
                '%) could pass it to ' +
                who(x.to) +
                ' (' +
                x.pct +
                '%) by selling ' +
                x.sell +
                '%' +
                (x.bad ? ' <span class="st-crit">· no money for a train</span>' : '') +
                '</li>'
              );
            })
            .join('') +
          '</ul>'
      );
    // certificate squeeze
    var sq = d.players.filter(function (p) {
      return p.certLimit && p.certs >= p.certLimit - 1;
    });
    if (sq.length)
      h.push(
        '<h3 class="rh">Certificate squeeze</h3><p>' +
          sq
            .map(function (p) {
              return who(p.name) + ' ' + p.certs + '/' + p.certLimit;
            })
            .join(' · ') +
          '</p>'
      );
    if (!h.length) return '';
    return (
      '<section class="card wide"><h2>Threat radar</h2><p class="sub">What the other players can do to the board and to you next: the next train, rust, presidencies and dumps.</p>' +
      h.join('') +
      '</section>'
    );
  }

  // ---------- Compact live cards for narrow screens (JNN-API 1.3) ----------
  // The live parts of the dashboard drawn small enough for a phone. JNN-Engine shows them in its phone layer,
  // where there is no room for the 18xx-JNNstats window beside it. The full-size cards in the dashboard stay as
  // they are; these are built from the same data model.

  // a list of log lines; past the first few, the rest folds away behind "N more"
  function foldList(lines, first) {
    var li = function (f) {
      return '<li class="' + (f.head ? 'head' : '') + '">' + esc(f.msg) + '</li>';
    };
    var rest = lines.slice(first);
    return (
      '<ul class="feed">' +
      lines.slice(0, first).map(li).join('') +
      '</ul>' +
      (rest.length
        ? '<details><summary>' +
          rest.length +
          ' more</summary><ul class="feed">' +
          rest.map(li).join('') +
          '</ul></details>'
        : '')
    );
  }
  // what happened since your own last move (or the latest moves when there is none), newest first
  function sinceHtml(d, me) {
    var rc = me && d.recap && d.recap.lines.length ? d.recap : null,
      lines = rc ? rc.lines : (d.feed || []).slice(0, 30);
    if (!lines.length) return '';
    return (
      '<section class="card lcard"><h2>' +
      (rc
        ? 'Since your last turn <small class="sm">' + rc.total + (rc.total >= 120 ? '+' : '') + ' lines</small>'
        : 'Latest moves') +
      '</h2><p class="sub">Newest first.' +
      (rc
        ? ''
        : !me
          ? ' Pick your name under <b>I am</b> to see everything since your own last move.'
          : d.recap
            ? ' Nothing has happened since your own last move.'
            : ' You have not moved yet in this game.') +
      '</p>' +
      foldList(lines, 8) +
      '</section>'
    );
  }
  // stock round helper, one company per row: price, shares left, where the price goes, the presidency
  function srHelperHtml(d, me, m) {
    var L = d.live;
    if (d.finished || !L || !L.market || !L.market.length) return '';
    var arrow = function (k, v) {
      if (v == null) return '—';
      var dl = v - k.price;
      return (
        '<b>' +
        esc(m(v)) +
        '</b> <span class="' +
        (dl > 0 ? 'up' : dl < 0 ? 'down' : 'flat') +
        '">' +
        (dl > 0 ? '▲' : dl < 0 ? '▼' : '■') +
        '</span>'
      );
    };
    return (
      '<section class="card lcard"><h2>Stock round helper</h2><p class="sub">Shares left, what a share pays, and where the price goes next' +
      (L.hasPreview ? ' (if the company earns what it did last time)' : '') +
      '.</p><ul class="srh">' +
      L.market
        .map(function (k) {
          var pres = !k.pres
            ? ''
            : '<div>President <span' +
              (k.pres.name === me ? ' class="mename"' : '') +
              '>' +
              esc(k.pres.name) +
              '</span> ' +
              k.pres.pct +
              '%' +
              (k.chal && k.need <= 2
                ? ' · <span class="' +
                  (k.need <= 1 ? 'st-crit">⚠ ' : 'st-warn">') +
                  esc(k.chal.name) +
                  ' (' +
                  k.chal.pct +
                  '%) ' +
                  (k.need <= 1
                    ? 'takes it with 1 more share' + (k.canTake ? '' : ', none available now')
                    : 'needs 2 more') +
                  '</span>'
                : '') +
              '</div>';
          return (
            '<li><div><i class="sw" style="background:' +
            displayColor(k.color, ST.dark) +
            '"></i><b>' +
            esc(k.name) +
            '</b> ' +
            esc(m(k.price)) +
            ' · IPO ' +
            (k.ipo ? k.ipo + '×' + k.sharePct + '%' : '0') +
            ' · market ' +
            (k.pool ? k.pool + '×' + k.sharePct + '%' : '0') +
            '</div><div class="sm">' +
            (k.dps == null
              ? 'No dividend yet'
              : 'Last ' + esc(m(k.dps)) + '/share' + (k.yield == null ? '' : ' (' + k.yield.toFixed(1) + '%)')) +
            (L.hasPreview ? ' · pays → ' + arrow(k, k.ifPay) + ' · withholds → ' + arrow(k, k.ifHold) : '') +
            '</div>' +
            pres +
            '</li>'
          );
        })
        .join('') +
      '</ul></section>'
    );
  }
  // how close the game is to ending
  function endClockHtml(d) {
    var en = d.live && d.live.end;
    if (d.finished || !en) return '';
    var parts = [];
    if (en.triggered)
      parts.push(
        '<p><b class="st-crit">The game end is triggered:</b> ' +
          esc(en.triggered.reason) +
          ', so it ends ' +
          esc(en.triggered.timing) +
          '.</p>'
      );
    else {
      if (en.bankORs != null)
        parts.push(
          '<p>About <b>' +
            (en.bankORs < 10 ? en.bankORs.toFixed(1) : Math.round(en.bankORs)) +
            ' operating rounds</b> until the bank runs dry at this pace.</p>'
        );
      (en.conditions || []).forEach(function (c) {
        if (c.via)
          parts.push(
            '<p>' +
              esc(c.text || c.reason) +
              ': the train that triggers it (<b>' +
              esc(c.via.train) +
              '</b>) is ' +
              (c.via.away === 1 ? 'the next one bought' : c.via.away + ' trains away') +
              '.</p>'
          );
      });
    }
    if (!parts.length) return '';
    return '<section class="card lcard"><h2>Game-end clock</h2>' + parts.join('') + '</section>';
  }
  // Turn pacing: time between moves per player, from the timestamps the site keeps
  function pacingCard(d, pal, me) {
    var P = d.pacing;
    if (!P || !P.rows.length) return '';
    var tot =
      P.rows.reduce(function (a, r) {
        return a + r.total;
      }, 0) || 1;
    var rows = P.rows.slice().sort(function (a, b) {
      return b.total - a.total;
    });
    var waitLine = '';
    if (!d.finished && !d.tt && d.live && d.live.acting.length) {
      var since = Date.now() - P.last;
      waitLine =
        '<p class="nowline" style="font-size:13px">Waiting on <b>' +
        d.live.acting.map(esc).join(', ') +
        '</b> for ' +
        dur(since) +
        '.</p>';
    }
    return (
      '<section class="card wide"><h2>Turn pacing</h2><p class="sub">Time between moves, from the timestamps 18xx.games keeps: each turn counts from the previous player\'s last move to this player\'s last move. In an asynchronous game this includes the time before someone opened the game. Game length so far: ' +
      dur(P.span) +
      '.</p>' +
      waitLine +
      '<div class="tw"><table class="tight"><thead><tr><th>Player</th><th>Turns</th><th>Typical turn</th><th>Longest</th><th>Total</th><th style="width:30%">Share of the clock</th></tr></thead><tbody>' +
      rows
        .map(function (r) {
          var col = pal[r.idx % pal.length];
          return (
            '<tr' +
            (me && r.name === me ? ' class="merow"' : '') +
            '><td>' +
            sqw(col) +
            esc(r.name) +
            '</td><td>' +
            r.turns +
            '</td><td>' +
            dur(r.median) +
            '</td><td>' +
            dur(r.longest) +
            '</td><td>' +
            dur(r.total) +
            '</td><td><div class="bar"><i style="width:' +
            ((r.total / tot) * 100).toFixed(1) +
            '%;background:' +
            col +
            '"></i></div></td></tr>'
          );
        })
        .join('') +
      '</tbody></table></div></section>'
    );
  }
  // draw the whole window from the data model: header, cards in their groups, then the charts and handlers
  function render(w, d) {
    var doc = w.document,
      dark = isDark(w),
      pal = playerPal(dark);
    ST.dark = dark;
    var m = d.money;
    var me = myName(
      d.players.map(function (p) {
        return p.name;
      })
    );
    var myTurn = !!me && !d.finished && !d.tt && !!d.live && d.live.acting.indexOf(me) >= 0;
    var soundOn = lsGet('xxStats.sound') === '1',
      armed = !!w.__xxAudio;
    doc.title =
      (myTurn ? '● Your turn · ' : '') +
      d.roundLabel +
      ' · ' +
      d.title +
      (privacyOn() ? '' : ' · ' + d.id) +
      ' · 18xx-JNNstats';
    doc.documentElement.setAttribute('data-theme', themePref() || 'dark');
    if (learnLevel()) doc.documentElement.setAttribute('data-learn', '1');
    else doc.documentElement.removeAttribute('data-learn');
    if (lsGet('xxStats.hc') === '1') doc.documentElement.setAttribute('data-contrast', 'high');
    else doc.documentElement.removeAttribute('data-contrast');
    try {
      var nst = doc.getElementById('xxn');
      if (nst) {
        var szp = sizePref(),
          want = szp === 'third' ? NARROW.replace('@media (max-width:720px)', '@media all') : NARROW;
        if (nst.textContent !== want) nst.textContent = want;
        nst.disabled = szp === 'half';
      }
    } catch (eN) {}
    if (ST.lookGame !== d.id && !d.tt) {
      ST.lookGame = d.id;
      ST.lookId = d.feed.length ? d.feed[0].id : 0;
    }
    if (!d.tt) ST.maxFeedId = d.feed.length ? d.feed[0].id : 0;
    var leader = Math.max.apply(
      null,
      d.players.map(function (p) {
        return p.value;
      })
    );
    var ranked = d.players.slice().sort(function (a, b) {
      return b.value - a.value;
    });
    var maxVal = leader || 1;

    var h = [];
    var newer = ST.latest && cmpVer(ST.latest, VERSION) > 0;
    h.push(
      '<header><div class="hr1"><h1>' +
        esc(d.title) +
        (privacyOn()
          ? ' <span class="pill" title="Privacy mode: players are shown as Player 1, 2… and game numbers are hidden" style="font-size:11px">🕶 private</span>'
          : ' <span style="color:var(--text-muted);font-weight:400">#' + esc(d.id) + '</span>') +
        '</h1>'
    );
    h.push(
      '<span class="kv">Round <b>' +
        esc(d.roundLabel) +
        '</b></span><span class="kv">Phase <b>' +
        esc(d.phase) +
        '</b></span>'
    );
    h.push(
      '<span class="kv">Bank <b data-f="bank" class="' +
        (d.bank <= 0 && !(d.primer && d.primer.bankUnlimited) ? 'st-crit' : '') +
        '">' +
        esc(d.primer && d.primer.bankUnlimited ? 'unlimited' : m(d.bank)) +
        '</b>' +
        (d.bank < 0 && !(d.primer && d.primer.bankUnlimited) ? ' <small class="st-crit">broken</small>' : '') +
        '</span>'
    );
    if (d.nextTrain)
      h.push(
        '<span class="kv opt">Next train <b>' + esc(d.nextTrain.name) + '</b> ' + esc(m(d.nextTrain.price)) + '</span>'
      );
    if (d.finished) h.push('<span class="pill" style="border-color:var(--crit);color:var(--crit)">Game over</span>');
    var aboutHtml =
      '<div class="ab"><a href="' +
      REPO_URL +
      '" target="_blank" rel="noopener" style="color:inherit">18xx-JNNstats v' +
      VERSION +
      ' by jimiste</a>' +
      (newer
        ? ST.latestSha
          ? ' · <a class="upd" href="#" title="Load the newest version now. It lasts until you reload the game page; the bookmark itself is not changed.">⬆ v' +
            esc(ST.latest) +
            ' available, click to update</a> <a class="upd" style="font-weight:400" href="' +
            REPO_URL +
            '/blob/main/CHANGELOG.md" target="_blank" rel="noopener">what is new</a>'
          : ' · <a class="upd" href="' +
            REPO_URL +
            '/blob/main/CHANGELOG.md" target="_blank" rel="noopener" title="A newer version exists. If you pinned a version, read the changelog, then update your bookmark.">⬆ v' +
            esc(ST.latest) +
            ' available</a>'
        : '') +
      ' · ' +
      d.actions +
      ' actions · updated ' +
      d.updated.toLocaleTimeString() +
      ' · ' +
      esc(d.tt ? 'viewing history' : ST.statusText || '') +
      (d.pin
        ? ' · <span class="st-warn" title="The site froze this game to an older version of the rules after a design change. The numbers here are replayed with that older version.">📌 pinned to version ' +
          esc(d.pin) +
          '</span>'
        : '') +
      (ST.verify
        ? ' · <span class="' +
          (ST.verify.ok ? 'st-good' : 'st-warn') +
          '" title="After each round the whole game is replayed from scratch and compared with the live numbers">' +
          (ST.verify.ok ? '✓ verified' : '⚠ corrected') +
          ' at ' +
          esc(ST.verify.at) +
          '</span>'
        : '') +
      '</div>';
    var updHtml = newer
      ? ST.latestSha
        ? '<a class="ib upd" id="upd" href="#" title="Load the newest version now. It lasts until you reload the game page; the bookmark itself is not changed.">⬆ v' +
          esc(ST.latest) +
          '</a>'
        : '<a class="ib upd" href="' +
          REPO_URL +
          '/blob/main/CHANGELOG.md" target="_blank" rel="noopener" title="A newer version exists. If you pinned a version, read the changelog, then update your bookmark.">⬆ v' +
          esc(ST.latest) +
          '</a>'
      : '';
    h.push(
      '<span class="grow"></span><span class="tb">' +
        '<button class="ib" id="rf" title="Refresh now">⟳</button>' +
        '<button class="ib" id="tt" title="History: step back through the game round by round">⏱</button>' +
        updHtml +
        '<details class="menu" id="mn"' +
        (ST.menuOpen ? ' open' : '') +
        '><summary class="ib" title="More">⋯</summary><div class="mp2">' +
        '<label class="mesel" style="display:flex;gap:6px;align-items:center">I am <select id="me"><option value="">…</option>' +
        d.players
          .map(function (p) {
            return '<option' + (p.name === me ? ' selected' : '') + '>' + esc(p.name) + '</option>';
          })
          .join('') +
        '</select></label>' +
        '<button class="ib" id="snd" title="' +
        (soundOn
          ? armed
            ? 'Sound on: plays when it becomes your turn. Click to switch off.'
            : 'Click once to arm the sound (browsers need a click)'
          : 'Sound off. Click to play a sound when it becomes your turn.') +
        '">' +
        (soundOn ? (armed ? '🔔 Sound on' : '🔔? Sound: click to arm') : '🔕 Sound off') +
        '</button>' +
        '<span class="szb" style="display:flex;gap:6px;align-items:center">Size <button class="ib' +
        (effSize(w) === 'half' ? ' on' : '') +
        '" id="sz-h" title="Half size: wide layout, and moves this window to the right half of the screen">Half</button><button class="ib' +
        (effSize(w) === 'third' ? ' on' : '') +
        '" id="sz-t" title="Third size: narrow single-column layout, and moves this window to the right third of the screen">Third</button></span>' +
        '<button class="ib" id="th" title="Switch between dark and light">' +
        (dark ? '🌙 Dark' : '☀ Light') +
        ' mode</button>' +
        '<span style="display:flex;gap:6px;flex-wrap:wrap">' +
        '<button class="ib' +
        (privacyOn() ? ' on' : '') +
        '" id="pv" title="Show players as Player 1, 2… and hide game numbers and chat, for screenshots you can share anywhere (key P)">🕶 Privacy</button>' +
        '<button class="ib' +
        (lsGet('xxStats.cb') === '1' ? ' on' : '') +
        '" id="cbp" title="Player colours that stay distinguishable with colour blindness">◐ Colour-blind</button>' +
        '<button class="ib' +
        (lsGet('xxStats.hc') === '1' ? ' on' : '') +
        '" id="hcp" title="Brighter text and stronger lines">◑ High contrast</button>' +
        '<button class="ib' +
        (followOn() ? ' on' : '') +
        '" id="fol" title="In a live game, bring the cards that matter in this kind of round to the top of Now: the stock round helper and market in a stock round, corporations, trains and routes in an operating round">↕ Follow the round</button>' +
        '<button class="ib" id="kb" title="Keyboard shortcuts (key ?)">⌨ Keys</button>' +
        '</span>' +
        '<span style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">🎓 Learning <select id="lrn" title="Explanations for new players: ⓘ next to words, a banner about the round, and the glossary. Beginner explains everything; Intermediate only the less obvious terms."><option value=""' +
        (learnLevel() ? '' : ' selected') +
        '>off</option><option value="beginner"' +
        (learnLevel() === 'beginner' ? ' selected' : '') +
        '>beginner</option><option value="intermediate"' +
        (learnLevel() === 'intermediate' ? ' selected' : '') +
        '>intermediate</option></select>' +
        '<button class="ib" id="gls" title="All terms explained, with this game\'s own numbers (key G)">📖 Glossary</button><button class="ib" id="lrt" title="Primer, concept cards, how this title differs from a classic game, and rules of thumb (key L)">📘 Learn this title</button><button class="ib" id="tour-b" title="A short guided walk through the most important cards">🧭 Tour</button></span>' +
        '<span style="display:flex;gap:6px;flex-wrap:wrap"><button class="ib" id="bgl" title="A simpler live layout: the essential cards first, the rest folded away, and Learning set to beginner. Your own layout is kept.">' +
        (lsGet('xxStats.layoutBackup') ? '↩ My own layout' : '🌱 Beginner layout') +
        '</button></span>' +
        '<button id="lr" title="Restore the default order and expand all sections">Reset <span id="lm">layout</span></button>' +
        '<span style="display:flex;gap:6px;align-items:center">Text size <button id="zo" title="Smaller text">A−</button><button id="zi" title="Larger text">A+</button></span> <button id="sh-v" class="ib" title="Copy a link that opens this game with your card layout (no names or other data are in it)">🔗</button> ' +
        '<button id="sz-a" class="ib" title="Pick the layout from the window width again (after using Half or Third)">Auto size</button> <button id="lc-open" class="ib" title="Copy or paste your card layout as text">Layout code…</button>' +
        '<form id="gf" style="display:flex;gap:6px"><input id="gi" placeholder="game # or link" size="14" value="' +
        esc(ST.giVal || '') +
        '"><button>Open</button></form>' +
        '<div style="color:var(--text-muted)">Look at another game, old or live.</div>' +
        '<button id="cmp-open" class="ib" title="Compare this game with others, or look at your history with the same friends">' +
        (ST.cmpOpen ? 'Hide' : 'Compare games…') +
        '</button>' +
        aboutHtml +
        '</div></details></span></div>'
    );
    h.push(
      (ST.ttOpen && ST.rounds && ST.rounds.length > 1
        ? (function () {
            var tl = ST.rounds.length - 1,
              ti = d.tt ? d.tt.idx : tl;
            return (
              '<div class="hr3' +
              (d.tt ? ' on' : '') +
              '"><span>⏱ History</span><button class="ib" id="tt-p" title="Previous round">◀</button><input type="range" id="tt-i" min="0" max="' +
              tl +
              '" value="' +
              ti +
              '"><button class="ib" id="tt-n" title="Next round">▶</button><b id="tt-l">' +
              (d.tt ? 'the game after ' + esc(d.tt.label) : 'Now') +
              '</b>' +
              (d.tt
                ? ' <span class="tt-note">paused, read only</span> <button class="lnk" id="tt-x">back to now</button>'
                : '') +
              '</div>'
            );
          })()
        : '') +
        (function () {
          var Lh = d.valueHistory.labels.length - 1,
            rows = d.players
              .map(function (p, i) {
                var sr = d.valueHistory.series[i],
                  cur = sr[Lh],
                  prev = Lh > 0 ? sr[Lh - 1] : null;
                return {
                  name: p.name,
                  col: pal[p.idx % pal.length],
                  v: p.value,
                  dv: cur != null && prev != null ? cur - prev : null
                };
              })
              .sort(function (a, b) {
                return b.v - a.v;
              });
          var GR = GROUPS[d.finished ? 'review' : 'live'];
          return (
            '<nav id="jump" aria-label="Scoreboard and sections">' +
            rows
              .map(function (r) {
                return (
                  '<span class="sb"><i class="sw" style="background:' +
                  r.col +
                  ';border-radius:50%"></i>' +
                  (me && r.name === me ? '<span class="mename">' + esc(r.name) + '</span>' : esc(r.name)) +
                  ' <b>' +
                  esc(m(r.v)) +
                  '</b>' +
                  (r.dv
                    ? ' <small class="' +
                      (r.dv > 0 ? 'st-good' : 'st-warn') +
                      '">' +
                      (r.dv > 0 ? '▲' : '▼') +
                      esc(m(Math.abs(r.dv))) +
                      '</small>'
                    : '') +
                  '</span>'
                );
              })
              .join('') +
            '<span class="jg">' +
            GR.map(function (g) {
              return '<button data-g="' + g.id + '">' + esc(g.title) + '</button>';
            }).join('') +
            '</span></nav>'
          );
        })() +
        '</header><main>' +
        roundBanner(d, me)
    );

    // ---------- Live sections: Now, What just happened, Stock round helper -----------------
    var L = d.live;
    var buysTxt = function (n) {
      return n === 1 ? 'on the next buy' : 'in ' + n + ' buys';
    };
    if (!d.finished && L) {
      h.push('<section class="card"><h2>Now</h2>');
      h.push(
        '<p class="nowline">' +
          (myTurn ? '<span class="pill yours">● Your turn</span> ' : '') +
          'To act: <b>' +
          (L.acting.length
            ? L.acting
                .map(function (a) {
                  return a === me ? '<span class="mename">' + esc(a) + '</span>' : esc(a);
                })
                .join(', ')
            : '—') +
          '</b>' +
          (L.current && L.acting.indexOf(L.current) < 0 ? ' for <b>' + esc(L.current) + '</b>' : '') +
          ' · ' +
          esc(d.roundLabel) +
          (L.isOR && L.orsInSet
            ? ' <span style="color:var(--text-muted)">(operating round ' +
              L.orNum +
              ' of ' +
              L.orsInSet +
              ' in this set' +
              (L.orsInSet - L.orNum > 0 ? ', ' + (L.orsInSet - L.orNum) + ' more to come' : ', then a stock round') +
              ')</span>'
            : '') +
          (L.priority ? ' · Priority deal: <b>' + esc(L.priority) + '</b>' : '') +
          '</p>'
      );
      if (L.order.length)
        h.push(
          '<div class="chips">' +
            L.order
              .map(function (o) {
                return (
                  '<span class="chip ' +
                  o.state +
                  '"' +
                  (o.color ? ' data-corp="' + esc(o.name) + '"' : '') +
                  ' title="' +
                  (o.state === 'done' ? 'has acted' : o.state === 'current' ? 'acting now' : 'still to act') +
                  (o.owner ? ' · president ' + esc(o.owner) : '') +
                  '">' +
                  (o.color ? '<i class="sw" style="background:' + displayColor(o.color, dark) + '"></i>' : '') +
                  (o.state === 'done' ? '✓ ' : o.state === 'current' ? '▶ ' : '') +
                  esc(o.name) +
                  '</span>'
                );
              })
              .join('') +
            '</div>'
        );
      h.push('<div class="tiles">');
      // Me
      if (me) {
        var mp = d.players.filter(function (p) {
            return p.name === me;
          })[0],
          mr = ranked.indexOf(mp) + 1;
        h.push(
          '<div class="tile"><div class="l">Me · ' +
            esc(me) +
            '</div><div class="v" data-f="me:v">' +
            esc(m(mp.value)) +
            ' <small class="sm">#' +
            mr +
            ' of ' +
            ranked.length +
            '</small></div>' +
            '<div class="d2">' +
            (mr === 1
              ? 'leading by ' + esc(m(mp.value - (ranked[1] ? ranked[1].value : 0)))
              : esc(m(leader - mp.value)) + ' behind ' + esc(ranked[0].name)) +
            '</div>' +
            '<div class="d2">Cash <b data-f="me:c">' +
            esc(m(mp.cash)) +
            '</b>' +
            (mp.certLimit
              ? ' · room for <b>' +
                Math.max(0, mp.certLimit - mp.certs) +
                '</b> more certificate' +
                (mp.certLimit - mp.certs === 1 ? '' : 's')
              : '') +
            '</div>' +
            (L.priority
              ? '<div class="d2">' +
                (L.priority === me ? 'You hold the priority deal' : 'Priority deal: ' + esc(L.priority)) +
                '</div>'
              : '') +
            '</div>'
        );
      } else {
        h.push(
          '<div class="tile"><div class="l">Me</div><div class="d2">Pick your name under <b>I am</b> in the <b>⋯</b> menu to highlight yourself everywhere and get a turn signal.</div></div>'
        );
      }
      // Train rush
      if (L.rush) {
        var ru = L.rush;
        h.push(
          '<div class="tile"><div class="l">Train rush · phase ' +
            esc(ru.phase) +
            '</div><div class="v ' +
            (ru.possible ? 'st-warn' : '') +
            '">' +
            (ru.possible ? '⚠ possible now' : 'not yet') +
            '</div>' +
            '<div class="d2">Phase ' +
            esc(ru.phase) +
            ' starts ' +
            buysTxt(ru.need) +
            ' (' +
            esc(m(ru.cost)) +
            ' of trains).</div>' +
            '<div class="d2">' +
            esc(/^all /.test(ru.scope) ? ru.scope.charAt(0).toUpperCase() + ru.scope.slice(1) : 'The ' + ru.scope) +
            ' hold ' +
            esc(m(ru.cash)) +
            ' and could buy <b>' +
            ru.bought +
            ' of ' +
            ru.need +
            '</b> from their treasuries' +
            (ru.who.length ? ' (' + esc(ru.who.join(', ')) + ')' : '') +
            '.</div>' +
            (ru.rust.length ? '<div class="d2 st-crit">Rusts: ' + esc(ru.rust.join(', ')) + '</div>' : '') +
            (ru.obsolete.length
              ? '<div class="d2 st-warn">Becomes obsolete: ' + esc(ru.obsolete.join(', ')) + '</div>'
              : '') +
            '</div>'
        );
      }
      // Game end
      var en = L.end;
      var endList = en.conditions
        .map(function (c) {
          return (
            '<div class="d2">• ' +
            esc(c.text || c.reason) +
            ' <span style="color:var(--text-muted)">(' +
            esc(c.timing) +
            ')</span>' +
            (c.via
              ? ' — trigger train <b>' +
                esc(c.via.train) +
                '</b> is ' +
                (c.via.away === 1 ? 'the next one bought' : c.via.away + ' trains away') +
                (c.via.ev ? '. ' + esc(c.via.ev) : '')
              : '') +
            '</div>'
          );
        })
        .join('');
      h.push(
        '<div class="tile"><div class="l">Game end</div>' +
          (en.triggered
            ? '<div class="v st-crit">Triggered</div><div class="d2">' +
              esc(en.triggered.reason) +
              ' → ends ' +
              esc(en.triggered.timing) +
              '</div>'
            : en.bankORs != null
              ? '<div class="v">≈ ' +
                (en.bankORs < 10 ? en.bankORs.toFixed(1) : Math.round(en.bankORs)) +
                ' <small class="sm">ORs of bank left at this pace</small></div><div class="d2">Bank ' +
                esc(m(d.bank)) +
                ', falling about ' +
                esc(m(en.bankDrop)) +
                ' per OR lately (a guess: payouts grow, so it is shorter in practice).</div>'
              : '<div class="v sm2">not triggered</div>') +
          (endList
            ? '<details class="d2" style="margin-top:6px"><summary style="cursor:pointer"><b>How the game can end</b></summary>' +
              endList +
              '</details>'
            : '') +
          '</div>'
      );
      h.push('</div></section>');
      h.push(yourTurnCard(d, me, m));
      h.push(watchOuts(d, me, m));
      h.push(threatRadar(d, me, m));

      // What just happened: latest moves, plus everything since your own last move
      var rc = me && d.recap && d.recap.lines.length ? d.recap : null;
      var fTab = ST.feedTab || (myTurn && rc ? 'since' : 'latest');
      if (fTab === 'since' && !rc) fTab = 'latest';
      h.push(
        '<section class="card"><h2>What just happened</h2>' +
          (rc
            ? '<div class="tabs" id="fd-tabs"><button data-t="latest"' +
              (fTab === 'latest' ? ' class="on"' : '') +
              '>Latest moves</button><button data-t="since"' +
              (fTab === 'since' ? ' class="on"' : '') +
              '>Since your last turn (' +
              rc.total +
              (rc.total >= 120 ? '+' : '') +
              ')</button></div>'
            : '') +
          '<div id="fd-latest"' +
          (fTab === 'latest' ? '' : ' hidden') +
          '><p class="sub">' +
          (learnLevel() ? '🎓 Tap a line to see why it happened. ' : '') +
          'Latest moves, newest first. <span class="newdot"></span> = since you last looked here <button id="seen" class="lnk">mark all as seen</button></p><ul class="feed">' +
          d.feed
            .map(function (f) {
              return (
                '<li class="' +
                (f.head ? 'head' : '') +
                (ST.lookId != null && f.id > ST.lookId ? ' new' : '') +
                '">' +
                esc(f.msg) +
                '</li>'
              );
            })
            .join('') +
          '</ul></div>' +
          (rc
            ? '<div id="fd-since"' +
              (fTab === 'since' ? '' : ' hidden') +
              '><p class="sub">Everything logged after your own last move, newest first.</p><ul class="feed">' +
              rc.lines
                .map(function (f) {
                  return '<li class="' + (f.head ? 'head' : '') + '">' + esc(f.msg) + '</li>';
                })
                .join('') +
              '</ul></div>'
            : '') +
          '</section>'
      );

      // Stock round helper
      if (L.market.length) {
        h.push(
          '<section class="card wide"><h2>Stock round helper</h2><p class="sub">Shares still available, what a share pays, and where the price goes next. ' +
            (L.hasPreview
              ? 'Price preview assumes the company earns the same as its last run.'
              : 'Price preview appears once the first operating round has been played.') +
            '</p><div class="tw"><table><thead><tr><th>Corp</th><th>Price</th><th title="Shares left in the initial offering">IPO</th><th title="Shares in the bank pool / market">Market</th><th title="Dividend per share at the last operating turn">Last div / share</th><th title="Last dividend per share as % of the share price">Yield</th><th>If it pays →</th><th>If it withholds →</th><th style="text-align:left">Presidency</th></tr></thead><tbody>'
        );
        L.market.forEach(function (k) {
          var arrow = function (v) {
            if (v == null) return '<span style="color:var(--text-muted)">—</span>';
            var dl = v - k.price;
            return (
              '<b>' +
              esc(m(v)) +
              '</b> <span class="' +
              (dl > 0 ? 'up' : dl < 0 ? 'down' : 'flat') +
              '">' +
              (dl > 0 ? '▲' : dl < 0 ? '▼' : '■') +
              (dl ? ' ' + esc(m(Math.abs(dl))) : '') +
              '</span>'
            );
          };
          var prs = !k.pres
            ? '<span style="color:var(--text-muted)">—</span>'
            : '<span' +
              (k.pres.name === me ? ' class="mename"' : '') +
              '>' +
              esc(k.pres.name) +
              '</span> ' +
              k.pres.pct +
              '%' +
              (k.chal
                ? k.need <= 1
                  ? ' <span class="st-crit">⚠ ' +
                    esc(k.chal.name) +
                    ' (' +
                    k.chal.pct +
                    '%) takes it with 1 more share' +
                    (k.canTake ? '' : ', none available now') +
                    '</span>'
                  : k.need === 2
                    ? ' <span class="st-warn">' + esc(k.chal.name) + ' (' + k.chal.pct + '%) needs 2 more</span>'
                    : ' <span style="color:var(--text-muted)">next: ' + esc(k.chal.name) + ' ' + k.chal.pct + '%</span>'
                : '');
          h.push(
            '<tr data-corp="' +
              esc(k.name) +
              '" data-mrow="' +
              esc(k.name) +
              '"><td><i class="sw" style="background:' +
              displayColor(k.color, dark) +
              '"></i><b>' +
              esc(k.name) +
              '</b>' +
              (k.orState === 'done'
                ? ' <small style="color:var(--text-muted)">ran</small>'
                : k.orState === 'current'
                  ? ' <small class="st-warn">▶ now</small>'
                  : '') +
              '</td><td data-f="mk:' +
              esc(k.name) +
              '">' +
              esc(m(k.price)) +
              '</td><td>' +
              (k.ipo ? k.ipo + ' × ' + k.sharePct + '%' : '<span style="color:var(--text-muted)">0</span>') +
              '</td><td>' +
              (k.pool ? k.pool + ' × ' + k.sharePct + '%' : '<span style="color:var(--text-muted)">0</span>') +
              '</td>' +
              '<td>' +
              (k.dps == null
                ? '—'
                : esc(m(k.dps)) +
                  (k.lastKind && k.lastKind !== 'payout'
                    ? ' <small style="color:var(--text-muted)">' + esc(k.lastKind) + '</small>'
                    : '')) +
              '</td><td>' +
              (k.yield == null ? '—' : k.yield.toFixed(1) + '%') +
              '</td>' +
              '<td title="' +
              (k.estRevenue != null ? 'if it pays out ' + esc(m(k.estRevenue)) : '') +
              '">' +
              arrow(k.ifPay) +
              '</td><td>' +
              arrow(k.ifHold) +
              '</td><td style="text-align:left">' +
              prs +
              '</td></tr>'
          );
        });
        h.push('</tbody></table></div></section>');
      }
    }

    // Stock market grid
    if (d.grid && d.grid.cells.length) {
      var gLast = d.gridHist.length - 1,
        gIdx = ST.gridIdx != null && ST.gridIdx < gLast ? ST.gridIdx : gLast;
      h.push(
        '<section class="card wide"><h2>Stock market</h2><p class="sub">Where every company stands on the market. Your own companies are outlined' +
          (me ? '' : ' once you pick your name under <b>I am…</b>') +
          '. Hover a company to find it everywhere.</p>'
      );
      if (gLast > 0)
        h.push(
          '<div class="gslide"><span>Round</span><input type="range" id="gr-i" min="0" max="' +
            gLast +
            '" value="' +
            gIdx +
            '"><b id="gr-l">' +
            esc(gIdx === gLast ? 'Now' : d.gridHist[gIdx].label) +
            '</b></div>'
        );
      h.push('<div id="gr-b">' + gridBody(d, dark, me, gIdx, m) + '</div></section>');
    }

    // Game log with a round slider
    if (d.gameLog && d.gameLog.rounds.length) {
      var glCol = {};
      d.players.forEach(function (p) {
        glCol[p.name] = pal[p.idx % pal.length];
      });
      var GL = d.gameLog,
        glLast = GL.rounds.length - 1,
        glIdx = ST.glIdx != null && ST.glGame === d.id && ST.glIdx <= glLast ? ST.glIdx : glLast;
      h.push(
        '<section class="card wide"><h2>Game log</h2><p class="sub">' +
          (learnLevel() ? '🎓 Tap a line to see why it happened. ' : '') +
          'Drag the slider (or use ◀ ▶ and the arrow keys) to read the game round by round. Search looks through the whole game.</p>' +
          '<div class="gslide"><span>Round</span><button id="gl-p" title="Previous round">◀</button><input type="range" id="gl-i" min="0" max="' +
          glLast +
          '" value="' +
          glIdx +
          '"><button id="gl-n" title="Next round">▶</button><b id="gl-l">' +
          esc(GL.rounds[glIdx].label) +
          '</b></div>' +
          '<div class="gltools"><input type="search" id="gl-q" placeholder="Search the whole log…" value="' +
          esc(ST.glQ || '') +
          '">' +
          (me && GL.meRound >= 0 ? ' <button id="gl-me" class="lnk">jump to my last move</button>' : '') +
          '</div>' +
          '<div class="tabs" id="gl-k">' +
          Object.keys(GL_NAMES)
            .map(function (k) {
              return (
                '<button class="pill' +
                (ST.glGame === d.id && ST.glKind === k ? ' cur' : '') +
                '" data-k="' +
                k +
                '">' +
                GL_NAMES[k] +
                '</button>'
              );
            })
            .join(' ') +
          ' <select id="gl-c"><option value="">All companies</option>' +
          d.ticker
            .map(function (t) {
              return (
                '<option' +
                (ST.glGame === d.id && ST.glCo === t.name ? ' selected' : '') +
                '>' +
                esc(t.name) +
                '</option>'
              );
            })
            .join('') +
          '</select></div>' +
          '<ul class="feed gl" id="gl-b">' +
          glBody(d, glIdx, ST.glQ, glCol, me) +
          '</ul></section>'
      );
    }

    // Stock ticker
    if (d.ticker && d.ticker.length) {
      h.push(
        '<section class="card wide"><h2>Stock ticker</h2><p class="sub">Share price now · change since the previous round · trend over the game</p><div class="ticker">'
      );
      d.ticker.forEach(function (tk) {
        var dlt = tk.prev != null ? tk.price - tk.prev : 0,
          pct = tk.prev ? (dlt / tk.prev) * 100 : 0;
        var cls = dlt > 0 ? 'up' : dlt < 0 ? 'down' : 'flat',
          arrow = dlt > 0 ? '▲' : dlt < 0 ? '▼' : '■';
        var tot = tk.first ? ((tk.price - tk.first) / tk.first) * 100 : 0;
        h.push(
          '<div class="tk' +
            (tk.closed ? ' closed' : '') +
            '" data-corp="' +
            esc(tk.name) +
            '" title="' +
            esc(tk.name) +
            ': ' +
            esc(m(tk.first)) +
            ' → ' +
            esc(m(tk.price)) +
            ' over the game (' +
            (tot >= 0 ? '+' : '') +
            tot.toFixed(0) +
            '%)"><div><span class="nm"><i class="sw" style="background:' +
            displayColor(tk.color, dark) +
            '"></i>' +
            esc(tk.name) +
            '</span>' +
            (tk.closed
              ? ' <small>' +
                (tk.into ? esc(tk.how) + ' <b data-corp="' + esc(tk.into) + '">' + esc(tk.into) + '</b>' : 'closed') +
                '</small>'
              : '') +
            '<div class="px" data-f="tp:' +
            esc(tk.name) +
            '">' +
            esc(m(tk.price)) +
            '</div><div class="ch ' +
            cls +
            '">' +
            arrow +
            ' ' +
            (dlt
              ? (dlt > 0 ? '+' : '−') + esc(m(Math.abs(dlt))) + ' (' + Math.abs(pct).toFixed(1) + '%)'
              : 'unchanged') +
            '</div></div>' +
            sparkline(tk.spark, tk.color, dark) +
            '</div>'
        );
      });
      h.push('</div></section>');
    }

    // Standings
    h.push(
      '<section class="card"><h2>Standings</h2><p class="sub">Player value = cash + shares at market price' +
        (d.finished ? ' (final)' : '') +
        ' <button id="cp" class="lnk" title="Copy the standings and share prices as plain text, to paste into chat">copy as text</button> <button id="cpi" class="lnk" title="' +
        (d.finished
          ? 'Copy a share card: the result, the Player value chart and the badges, as one picture for chat'
          : 'Copy the standings and the Player value chart as a picture, to paste into chat') +
        '">' +
        (d.finished ? 'copy share card' : 'copy as image') +
        '</button></p><div class="tw"><table><thead><tr><th>#</th><th style="text-align:left">Player</th><th>Value</th><th style="width:30%"></th><th>Gap</th><th>Cash</th><th>Certs</th></tr></thead><tbody>'
    );
    ranked.forEach(function (p, i) {
      var c = pal[p.idx % pal.length];
      var certCls =
        p.certLimit && p.certs >= p.certLimit ? 'st-crit' : p.certLimit && p.certs >= p.certLimit - 1 ? 'st-warn' : '';
      var isAct = !d.finished && L && L.acting.indexOf(p.name) >= 0;
      h.push(
        '<tr data-prow="' +
          esc(p.name) +
          '" class="' +
          (p.name === me ? 'merow' : '') +
          (isAct ? ' actrow' : '') +
          '"><td>' +
          (i + 1) +
          '</td><td style="text-align:left">' +
          (isAct ? '<span class="act" title="to act now">▶</span> ' : '') +
          '<i class="sw" style="background:' +
          c +
          '"></i>' +
          esc(p.name) +
          (p.name === me ? ' <small>(me)</small>' : '') +
          (p.bankrupt ? ' <span class="pill">bankrupt</span>' : '') +
          '</td><td><b data-f="pv:' +
          esc(p.name) +
          '">' +
          esc(m(p.value)) +
          '</b></td>'
      );
      h.push(
        '<td><div class="bar"><i style="width:' +
          ((p.value / maxVal) * 100).toFixed(1) +
          '%;background:' +
          c +
          '"></i></div></td>'
      );
      h.push(
        '<td>' +
          (i === 0 ? '—' : '−' + esc(m(leader - p.value))) +
          '</td><td data-f="pc:' +
          esc(p.name) +
          '">' +
          esc(m(p.cash)) +
          '</td><td class="' +
          certCls +
          '" title="' +
          (p.certLimit ? 'room for ' + Math.max(0, p.certLimit - p.certs) + ' more' : '') +
          '">' +
          p.certs +
          (p.certLimit
            ? '/' +
              p.certLimit +
              ' <small style="color:var(--text-muted)">(' +
              Math.max(0, p.certLimit - p.certs) +
              ' free)</small>'
            : '') +
          '</td></tr>'
      );
    });
    h.push(
      '</tbody></table></div>' +
        (d.certNote
          ? '<p class="sub" style="margin:6px 0 0"><span class="st-warn">Certificate limit changed from ' +
            d.certNote.from +
            ' to ' +
            d.certNote.to +
            ' at ' +
            esc(d.certNote.at) +
            '.</span> In some titles it changes again with phases or the number of companies.</p>'
          : '') +
        '</section>'
    );

    // Value history
    var vModel = modeModel({
      labels: d.valueHistory.labels,
      fmt: m,
      series: d.players.map(function (p, i) {
        return { name: p.name, color: pal[p.idx % pal.length], values: d.valueHistory.series[i], bold: p.name === me };
      })
    });
    var lm = [],
      prevLead = -1;
    vModel.labels.forEach(function (lb, k) {
      var bi = -1,
        bv = -Infinity;
      vModel.series.forEach(function (s, i) {
        var v = s.values[k];
        if (v != null && v > bv) {
          bv = v;
          bi = i;
        }
      });
      if (prevLead >= 0 && bi >= 0 && bi !== prevLead)
        lm.push({ series: vModel.series[bi].name, idx: k, text: vModel.series[bi].name + ' takes the lead' });
      if (bi >= 0) prevLead = bi;
    });
    var vTake = '';
    try {
      var vr = d.players.slice().sort(function (a, b) {
        return b.value - a.value;
      });
      if (vr.length > 1)
        vTake =
          '<p class="take"><b>' +
          esc(vr[0].name) +
          '</b> ' +
          (d.finished ? 'won' : 'leads') +
          ' by <b>' +
          esc(m(vr[0].value - vr[1].value)) +
          '</b> · ' +
          (lm.length ? lm.length + (lm.length === 1 ? ' lead change' : ' lead changes') : 'no lead changes') +
          '</p>';
    } catch (eT) {}
    var evKey = (d.events || []).length
      ? '<span class="evk"><span style="color:var(--accent)">▲</span> phase begins &nbsp;<span style="color:var(--crit)">▲</span> company closed or merged &nbsp;(hover a triangle)</span>'
      : '';
    var vChart = lineChart(vModel, {
      title: 'Player value over time',
      dark: dark,
      events: d.events,
      log: ST.chartMode === 'log',
      snap: ST.chartMode === 'pct'
    });
    h.push(
      '<section class="card"><h2>Player value over time</h2><p class="sub">Value at the end of each round ' +
        modeBar() +
        '<br>' +
        evKey +
        '</p>' +
        vTake +
        legend(vModel.series) +
        '<div class="chart" id="c-value">' +
        vChart.svg +
        '<div class="tip"></div></div></section>'
    );

    // Revenue
    var rModel = { labels: d.revenue.labels, fmt: m, series: d.revenue.series };
    var rChart = lineChart(rModel, { title: 'Company revenue per OR', dark: dark, events: d.events });
    h.push(
      '<section class="card"><h2>Company revenue per operating round</h2><p class="sub">● paid out &nbsp;◉ half &nbsp;○ withheld / no run &nbsp;┄ minor<br>' +
        evKey +
        '</p>' +
        legend(rModel.series, dark) +
        '<div class="chart" id="c-rev">' +
        rChart.svg +
        '<div class="tip"></div></div></section>'
    );
    if (d.routes && d.routes.length) {
      var rtCol = {};
      d.ticker.forEach(function (t) {
        rtCol[t.name] = displayColor(t.color, dark);
      });
      var rtLast = d.routes.length - 1,
        rtIdx = ST.rtIdx != null && ST.rtGame === d.id && ST.rtIdx <= rtLast ? ST.rtIdx : rtLast;
      h.push(
        '<section class="card wide"><h2>Routes &amp; revenue</h2><p class="sub">What each company ran in an operating round: train, revenue and stops, as the engine logs them.' +
          (CONFIG[d.title] && CONFIG[d.title].trainClass
            ? ' ' +
              Object.keys(CONFIG[d.title].trainClass)
                .map(function (k) {
                  var c = CONFIG[d.title].trainClass[k];
                  return c[0] + ' ' + c[1];
                })
                .join(' &nbsp; ')
            : '') +
          '</p>' +
          '<div class="rtsel"><button id="rt-p" title="Earlier round">◀</button><select id="rt-s">' +
          d.routes
            .map(function (r, i) {
              return '<option value="' + i + '"' + (i === rtIdx ? ' selected' : '') + '>' + esc(r.label) + '</option>';
            })
            .join('') +
          '</select><button id="rt-n" title="Later round">▶</button></div>' +
          '<div class="tw" id="rt-b">' +
          rtBody(d, rtIdx, rtCol) +
          '</div>' +
          (d.hexMap
            ? '<p class="sub" style="margin:8px 0 4px"><button id="rt-mb" class="lnk">' +
              (ST.rtMap ? '▾ Hide the map sketch' : '🗺 Show the routes on a map sketch') +
              '</button></p><div id="rt-map">' +
              (ST.rtMap ? rtMapHtml(d, rtIdx, ST.rtCorp) : '') +
              '</div>'
            : '') +
          '</section>'
      );
    }

    // Share prices
    var pModel = modeModel({ labels: d.prices.labels, fmt: m, series: d.prices.series });
    var pTake = '';
    try {
      var pg = d.prices.series
        .map(function (s) {
          var vs = s.values.filter(function (v) {
            return v != null;
          });
          return { n: s.name, a: vs[0], b: vs[vs.length - 1], hi: Math.max.apply(null, vs) };
        })
        .filter(function (x) {
          return x.a > 0;
        });
      if (pg.length) {
        pg.sort(function (a, b) {
          return b.b / b.a - a.b / a.a;
        });
        var up = pg[0];
        pTake =
          '<p class="take">Biggest climb: <b>' +
          esc(up.n) +
          '</b> ' +
          esc(m(up.a)) +
          ' → ' +
          esc(m(up.b)) +
          (up.hi > up.b ? ' (peak ' + esc(m(up.hi)) + ')' : '') +
          '</p>';
      }
    } catch (eP) {}
    var pChart = lineChart(pModel, {
      title: 'Share price',
      dark: dark,
      events: d.events,
      log: ST.chartMode === 'log',
      snap: ST.chartMode === 'pct'
    });
    h.push(
      '<section class="card"><h2>Share price</h2><p class="sub">Market price at the end of each round ' +
        modeBar() +
        '<br>' +
        evKey +
        '</p>' +
        pTake +
        legend(pModel.series, dark) +
        '<div class="chart" id="c-price">' +
        pChart.svg +
        '<div class="tip"></div></div></section>'
    );

    // Portfolio
    var meIdx = d.players
      .map(function (p) {
        return p.name;
      })
      .indexOf(me);
    var pfSel = Math.min(ST.pfPlayer != null ? ST.pfPlayer : Math.max(0, meIdx), d.portfolio.length - 1);
    if (d.portfolio.length && d.portfolio[0].labels.length > 1) {
      h.push(
        '<section class="card wide"><h2>Portfolios</h2><p class="sub">What each player holds, valued at the market price at the end of each round. Grey is cash, sand is private companies, blue-grey is anything else the title counts in player value (such as bids or debts); layers below zero are short positions or debts.</p>'
      );
      h.push(
        '<div class="tabs" id="pf-tabs">' +
          d.portfolio
            .map(function (p, i) {
              return (
                '<button data-i="' +
                i +
                '"' +
                (i === pfSel ? ' class="on"' : '') +
                '><i class="sw" style="background:' +
                pal[d.players[i].idx % pal.length] +
                '"></i>' +
                esc(p.name) +
                '</button>'
              );
            })
            .join('') +
          '</div>'
      );
      h.push('<div class="chart" id="c-pf"></div>');
      // holdings matrix
      var hc = d.holdings.corps;
      var anyPriv = d.holdings.rows.some(function (r) {
        return r.priv;
      });
      var anyOther = d.holdings.rows.some(function (r) {
        return r.other;
      });
      h.push(
        '<h2 style="margin-top:12px">Holdings now</h2><p class="sub"><span class="pres">★</span> president · value at current market price</p><div class="tw"><table><thead><tr><th>Player</th>' +
          hc
            .map(function (cn) {
              var col =
                (
                  d.ticker.find(function (t) {
                    return t.name === cn;
                  }) || {}
                ).color || '#999';
              return (
                '<th data-corp="' +
                esc(cn) +
                '"><i class="sw" style="background:' +
                displayColor(col, dark) +
                '"></i>' +
                esc(cn) +
                '</th>'
              );
            })
            .join('') +
          '<th>Shares total</th>' +
          (anyPriv ? '<th>Privates</th>' : '') +
          (anyOther ? '<th title="Other parts of player value, such as bids or debts">Other</th>' : '') +
          '<th>Cash</th></tr></thead><tbody>'
      );
      d.holdings.rows.forEach(function (row) {
        var tot = 0;
        h.push(
          '<tr><td><i class="sw" style="background:' +
            pal[row.idx % pal.length] +
            '"></i>' +
            esc(row.name) +
            '</td>' +
            hc
              .map(function (cn) {
                var c = row.cells[cn];
                if (!c) return '<td data-corp="' + esc(cn) + '" style="color:var(--text-muted)">·</td>';
                tot += c.val;
                return (
                  '<td data-corp="' +
                  esc(cn) +
                  '"><span class="' +
                  (c.pct < 0 ? 'short' : '') +
                  '">' +
                  (c.pres ? '<span class="pres">★</span> ' : '') +
                  c.pct +
                  '%' +
                  (c.pct < 0 ? ' short' : '') +
                  '</span><span class="cellv">' +
                  esc(m(c.val)) +
                  '</span></td>'
                );
              })
              .join('') +
            '<td><b>' +
            esc(m(tot)) +
            '</b></td>' +
            (anyPriv ? '<td>' + (row.priv ? esc(m(row.priv)) : '') + '</td>' : '') +
            (anyOther ? '<td>' + (row.other ? esc(m(row.other)) : '') + '</td>' : '') +
            '<td>' +
            esc(m(row.cash)) +
            '</td></tr>'
        );
      });
      h.push('</tbody></table></div></section>');
    }

    // Trains
    var totalLeft = d.trainGroups.reduce(function (a, g) {
      return a + (g.unlimited ? 0 : g.available);
    }, 0);
    var unlimitedLeft = d.trainGroups.some(function (g) {
      return g.unlimited && g.available;
    });
    var B = d.bank2,
      bankHtml = '',
      bankCashTile = '';
    if (B) {
      var trChip = function (r2, i2) {
        return (
          '<span class="chip' +
          (i2 === 0 ? ' next' : '') +
          '">' +
          (i2 === 0 ? '▶ ' : '') +
          esc(r2.name) +
          (r2.n > 1 ? ' × ' + r2.n : '') +
          ' · ' +
          esc(m(r2.price)) +
          '</span>'
        );
      };
      var shChip = function (x) {
        return (
          '<span class="chip" data-corp="' +
          esc(x.name) +
          '"><i class="sw" style="background:' +
          displayColor(x.color || '#999', dark) +
          '"></i>' +
          esc(x.name) +
          ' ' +
          x.n +
          ' × ' +
          x.pct +
          '%</span>'
        );
      };
      bankCashTile =
        '<div class="tile"><div class="l">Bank cash</div><div class="v">' + esc(m(B.cash)) + '</div></div>';
      var none = '<span style="color:var(--text-muted)">none</span>';
      bankHtml =
        '<div class="bankrow">' +
        '<div class="bb"><div class="bl">Trains still to come, in order (first = next bought)</div><div class="dq" data-bank="depot">' +
        (B.up.length ? B.up.map(trChip).join('') : '<span style="color:var(--text-muted)">none left</span>') +
        '</div>' +
        (B.pool.length
          ? '<div class="bl">In the bank pool (discarded, can be bought)</div><div class="dq" data-bank="trainpool">' +
            B.pool
              .map(function (r2) {
                return (
                  '<span class="chip">' +
                  esc(r2.name) +
                  (r2.n > 1 ? ' × ' + r2.n : '') +
                  ' · ' +
                  esc(m(r2.price)) +
                  '</span>'
                );
              })
              .join('') +
            '</div>'
          : '') +
        '</div>' +
        '<div class="bb"><div class="bl">Shares in the initial offering</div><div class="dq" data-bank="ipo">' +
        (B.ipo.length ? B.ipo.map(shChip).join('') : none) +
        '</div></div>' +
        '<div class="bb"><div class="bl">Shares in the market (bank pool)</div><div class="dq" data-bank="pool">' +
        (B.mpool.length ? B.mpool.map(shChip).join('') : none) +
        '</div></div></div>';
    }

    h.push(
      '<section class="card wide"><h2>Trains, phases &amp; Bank</h2><p class="sub">What is left in the bank, what is running, and what rusts next</p>'
    );
    h.push(
      '<div class="tiles">' +
        bankCashTile +
        '<div class="tile"><div class="l">Trains left in bank</div><div class="v">' +
        totalLeft +
        (unlimitedLeft ? ' <small style="font-size:13px;color:var(--text-muted)">+ unlimited</small>' : '') +
        '</div></div>'
    );
    h.push(
      '<div class="tile"><div class="l">Next train</div><div class="v">' +
        (d.nextTrain
          ? esc(d.nextTrain.name) +
            ' <small style="font-size:13px;color:var(--text-muted)">' +
            esc(m(d.nextTrain.price)) +
            '</small>'
          : '—') +
        '</div></div>'
    );
    var nextPhase = d.phases.find(function (p) {
      return p.status === 'future';
    });
    h.push(
      '<div class="tile"><div class="l">Next phase</div><div class="v">' +
        (nextPhase
          ? esc(nextPhase.name) +
            ' <small style="font-size:13px;color:var(--text-muted)">' +
            (nextPhase.inPurchases > 0
              ? nextPhase.inPurchases === 1
                ? 'on next buy'
                : 'in ' + nextPhase.inPurchases + ' buys'
              : '') +
            '</small>'
          : '—') +
        '</div></div>'
    );
    var rg = d.trainGroups
      .filter(function (g) {
        return g.owned && g.rustIn > 0;
      })
      .sort(function (a, b) {
        return a.rustIn - b.rustIn;
      })[0];
    var hit = rg
      ? d.trainGroups.filter(function (g) {
          return g.owned && g.rustIn === rg.rustIn;
        })
      : [];
    var hitCorps = {};
    hit.forEach(function (g) {
      Object.keys(g.owners).forEach(function (o) {
        hitCorps[o] = 1;
      });
    });
    h.push(
      '<div class="tile"><div class="l">Next rust</div><div class="v">' +
        (rg
          ? esc(
              hit
                .map(function (g) {
                  return g.sym;
                })
                .join(' + ')
            ) +
            ' <small style="font-size:13px;color:var(--text-muted)">' +
            (rg.rustIn === 1 ? 'on next buy' : 'in ' + rg.rustIn + ' buys') +
            '</small><div style="font-size:11px;font-weight:400;color:var(--text-muted)">hits ' +
            esc(Object.keys(hitCorps).join(', ')) +
            '</div>'
          : '<span style="font-size:14px;color:var(--text-muted)">no rust ahead</span>') +
        '</div></div></div>'
    );
    h.push(bankHtml);

    h.push(
      '<div class="phases">' +
        d.phases
          .map(function (p) {
            return (
              '<div class="phase ' +
              p.status +
              '"><div class="n">' +
              esc(p.name) +
              '</div><div class="d">limit ' +
              esc(p.trainLimit) +
              (p.ors ? ' · ' + esc(p.ors) + ' OR' : '') +
              '</div>' +
              (p.status === 'future' && p.inPurchases > 0
                ? '<div class="d">' + (p.inPurchases === 1 ? 'next buy' : 'in ' + p.inPurchases + ' buys') + '</div>'
                : p.status === 'current'
                  ? '<div class="d">now</div>'
                  : '') +
              '</div>'
            );
          })
          .join('') +
        '</div>'
    );

    h.push(
      '<div class="tw"><table class="tight"><thead><tr><th>Train</th><th>Variants</th><th>Price</th><th>In bank</th><th>Pool</th><th>Running</th><th>Rusted / gone</th><th style="width:9%">Supply</th><th title="Rusted trains are removed">Rusts when</th><th title="Obsolete is not rusted: the train is on its way out under the rules of this title">Obsolete when</th><th style="text-align:left;min-width:110px">Held by</th></tr></thead><tbody>'
    );
    d.trainGroups.forEach(function (g) {
      var tot = g.total || 1;
      var isNext = d.nextTrain && d.nextTrain.sym === g.sym;
      h.push(
        '<tr' +
          (isNext ? ' style="background:color-mix(in srgb,var(--accent) 10%,transparent)"' : '') +
          '><td><b>' +
          esc(g.sym) +
          '</b>' +
          (isNext ? ' <span class="pill cur">next</span>' : '') +
          '</td><td>' +
          esc(
            g.names
              .filter(function (n) {
                return n !== g.sym;
              })
              .join(', ') || g.names.join(', ')
          ) +
          '</td><td>' +
          esc(m(g.price)) +
          '</td>'
      );
      h.push(
        '<td><b>' +
          (g.unlimited && g.available
            ? '∞'
            : g.available
              ? g.available
              : '<span style="color:var(--text-muted)">0</span>') +
          '</b></td><td>' +
          (g.pool || '') +
          '</td><td>' +
          (g.owned || '') +
          '</td><td>' +
          (g.rusted + g.removed || '') +
          '</td>'
      );
      h.push(
        '<td><div class="bar" title="bank / running / rusted">' +
          (g.available ? '<i style="width:' + (g.available / tot) * 100 + '%;background:var(--accent)"></i>' : '') +
          (g.pool ? '<i style="width:' + (g.pool / tot) * 100 + '%;background:var(--warn)"></i>' : '') +
          (g.owned ? '<i style="width:' + (g.owned / tot) * 100 + '%;background:var(--good)"></i>' : '') +
          (g.rusted + g.removed
            ? '<i style="width:' +
              ((g.rusted + g.removed) / tot) * 100 +
              '%;background:var(--text-muted);opacity:.45"></i>'
            : '') +
          '</div></td>'
      );
      h.push(
        '<td>' +
          (g.rustsOn
            ? esc(g.rustsOn) +
              (g.owned && g.rustIn > 0 ? ' <small class="st-crit">' + buysTxt(g.rustIn) + '</small>' : '')
            : '—') +
          '</td><td>' +
          (g.obsoleteOn
            ? esc(g.obsoleteOn) +
              (g.owned && g.obsIn > 0 ? ' <small class="st-warn">' + buysTxt(g.obsIn) + '</small>' : '')
            : '—') +
          '</td><td style="white-space:normal;text-align:left;min-width:110px">' +
          Object.keys(g.owners)
            .map(function (o) {
              var cc = d.corps.filter(function (x) {
                return x.name === o;
              })[0];
              return (
                (cc && cc.color ? '<i class="sw" style="background:' + displayColor(cc.color, dark) + '"></i>' : '') +
                esc(o + (g.owners[o] > 1 ? '×' + g.owners[o] : ''))
              );
            })
            .join(', ') +
          '</td></tr>'
      );
    });
    h.push(
      '</tbody></table></div><p class="sub" style="margin-top:6px"><i class="sw" style="background:var(--accent)"></i>in bank <i class="sw" style="background:var(--warn);margin-left:10px"></i>bank pool <i class="sw" style="background:var(--good);margin-left:10px"></i>running <i class="sw" style="background:var(--text-muted);opacity:.45;margin-left:10px"></i>rusted / removed</p></section>'
    );

    // Corporations
    var anyLoans = d.corps.some(function (c) {
      return c.loans > 0;
    });
    h.push(
      '<section class="card wide"><h2>Corporations</h2><p class="sub">Treasury vs next train, train health, recent results</p><div class="tw"><table class="tight"><thead><tr><th>Corp</th><th>President</th><th>Price</th><th>Treasury</th><th>' +
        (d.cheapest
          ? 'Cheapest train (' +
            esc(d.cheapest.name) +
            (d.cheapest.pool ? ', bank pool' : '') +
            ' ' +
            esc(m(d.cheapest.price)) +
            ')'
          : 'Buy a train') +
        '</th><th>Trains</th><th>Train status</th><th title="Station tokens not yet placed / total">Tokens left</th>' +
        (anyLoans
          ? '<th>Loans</th><th title="Interest this company owes at its next operating turn">Interest due</th>'
          : '') +
        '<th>Last revenue</th><th>Avg last 3</th></tr></thead><tbody>'
    );
    d.corps.forEach(function (c) {
      var ohs = c.oh.slice().sort(function (a, b) {
        return a.t * 100 + a.r - (b.t * 100 + b.r);
      });
      var last = ohs[ohs.length - 1];
      var l3 = ohs.slice(-3);
      var avg = l3.length
        ? l3.reduce(function (a, o) {
            return a + o.revenue;
          }, 0) / l3.length
        : null;
      var b = c.buy,
        can = !b
          ? '—'
          : b.kind === 'full'
            ? '<span style="color:var(--text-muted)">at train limit</span>'
            : b.kind === 'treasury'
              ? '<span class="st-good">✓ from treasury</span>'
              : b.kind === 'emergency'
                ? '<span class="st-warn" title="Not a normal purchase: the company cannot pay, so the president must add personal cash (emergency buy)">⚠ emergency buy: ' +
                  esc(c.president) +
                  ' adds ' +
                  esc(m(b.add)) +
                  '</span>'
                : b.kind === 'stuck'
                  ? '<span class="st-crit" title="Not a normal purchase: treasury plus the president\'s cash is not enough, so shares must be sold or the president goes bankrupt">⚠ emergency buy: ' +
                    esc(m(b.shortAfter)) +
                    ' short even with ' +
                    esc(c.president) +
                    "'s cash</span>"
                  : '<span style="color:var(--text-muted)">short ' + esc(m(b.add)) + '</span>';
      if (b && b.loanRoom && b.kind !== 'treasury' && b.kind !== 'full')
        can += ' <small style="color:var(--text-muted)">or take a loan (' + b.loanRoom + ' left)</small>';
      var obsSoon = c.obsIn.filter(function (x) {
        return x > 0 && x <= 3;
      });
      var status = c.needsTrains
        ? '<span class="st-warn" title="New company that has not operated yet">⚠ needs trains</span>'
        : c.trainless
          ? '<span class="st-crit">⚠ no trains</span>'
          : c.allRustAt != null
            ? '<span class="st-crit">⚠ trainless ' +
              (c.allRustAt === 1 ? 'on next buy' : 'in ' + c.allRustAt + ' buys') +
              '</span>'
            : c.rustIn.some(function (x) {
                  return x >= 0;
                })
              ? '<span class="st-warn">◐ ' +
                c.rustIn.filter(function (x) {
                  return x >= 0;
                }).length +
                ' will rust</span>'
              : '<span class="st-good">✓ safe</span>';
      if (obsSoon.length)
        status +=
          ' <span class="st-warn" title="Obsolete is not rusted: the train is on its way out under this title\'s rules">◔ ' +
          obsSoon.length +
          ' obsolete ' +
          buysTxt(Math.min.apply(null, obsSoon)) +
          '</span>';
      h.push(
        '<tr data-corp="' +
          esc(c.name) +
          '" data-crow="' +
          esc(c.name) +
          '"' +
          (!d.finished && L && L.current === c.name && L.isOR ? ' class="actrow"' : '') +
          '><td>' +
          (!d.finished && L && L.current === c.name && L.isOR
            ? '<span class="act" title="operating now">▶</span> '
            : '') +
          '<i class="sw" style="background:' +
          displayColor(c.color, dark) +
          '"></i><b>' +
          esc(c.name) +
          '</b></td><td>' +
          esc(c.president) +
          '</td><td>' +
          (c.price != null ? esc(m(c.price)) : '—') +
          '</td><td data-f="ct:' +
          esc(c.name) +
          '">' +
          esc(m(c.cash)) +
          '</td><td>' +
          can +
          '</td>'
      );
      h.push(
        '<td style="white-space:normal;min-width:70px">' +
          (c.trains
            .map(function (t) {
              return '<span style="white-space:nowrap">' + trainGlyph(d.title, t.name) + esc(t.name) + '</span>';
            })
            .join(', ') || '—') +
          '</td><td style="white-space:normal;min-width:90px">' +
          status +
          '</td><td>' +
          (c.tokensTotal ? c.tokensLeft + '/' + c.tokensTotal : '—') +
          '</td>' +
          (anyLoans
            ? '<td>' +
              (c.loans ? c.loans + (c.maxLoans ? '/' + c.maxLoans : '') : '') +
              '</td><td>' +
              (c.interestOwed ? esc(m(c.interestOwed)) : '') +
              '</td>'
            : '')
      );
      h.push(
        '<td>' +
          (last
            ? esc(m(last.revenue)) +
              (last.kind && last.kind !== 'payout'
                ? ' <small style="color:var(--text-muted)">' + esc(last.kind) + '</small>'
                : '')
            : '—') +
          '</td><td>' +
          (avg != null ? esc(m(avg)) : '—') +
          '</td></tr>'
      );
    });
    h.push('</tbody></table></div>');
    if (d.loanInfo)
      h.push(
        '<p class="sub" style="margin:6px 0 0">Loans: ' +
          d.loanInfo.total +
          ' outstanding' +
          (d.loanInfo.value ? ' at ' + esc(m(d.loanInfo.value)) + ' each' : '') +
          ' · interest rate <b>' +
          d.loanInfo.rate +
          '%</b>' +
          (d.loanInfo.future != null && d.loanInfo.future !== d.loanInfo.rate
            ? ' now, <b>' + d.loanInfo.future + '%</b> next'
            : '') +
          ' · total interest due next operating round <b>' +
          esc(m(d.loanInfo.owed)) +
          '</b></p>'
      );
    if (d.notes.length)
      h.push(
        '<ul class="notes">' +
          d.notes
            .map(function (n) {
              return '<li>' + esc(n) + '</li>';
            })
            .join('') +
          '</ul>'
      );
    h.push('</section>');

    // Loans, shorts and takeovers (1817 family)
    var dlModel = null,
      dlChart = null;
    if (d.deal) {
      var dh = dealHtml(d, me, dark);
      if (d.debt) {
        dlModel = {
          labels: d.debt.labels,
          fmt: function (v) {
            return v % 1 ? '' : v + (v === 1 ? ' loan' : ' loans');
          },
          series: d.debt.series
        };
        dlChart = lineChart(dlModel, { title: 'Loans per company', dark: dark, events: d.events, height: 200 });
      }
      h.push(
        dh.replace(
          '<!--debtchart-->',
          dlChart
            ? '<h3 class="dh3">Loans over time</h3><p class="sub" style="margin:0 0 4px">Loans each company holds at the end of each round.</p>' +
                legend(dlModel.series, dark) +
                '<div class="chart" id="c-debt">' +
                dlChart.svg +
                '<div class="tip"></div></div>'
            : ''
        )
      );
    }

    // Minors & private companies
    if ((d.minors && d.minors.length) || (d.companies && d.companies.length)) {
      h.push(
        '<section class="card wide"><h2>Minors &amp; private companies</h2><p class="sub">Who owned what, and when it changed hands or closed</p><div class="tw"><table><thead><tr><th>Company</th><th>Type</th><th>Value</th><th>Revenue</th><th style="text-align:left">Ownership timeline</th><th>Status</th></tr></thead><tbody>'
      );
      var tl = function (items) {
        return (
          '<div class="tl">' +
          items
            .map(function (it, i) {
              return (
                (i ? '<small>→</small>' : '') +
                '<span class="o">' +
                esc(it.owner || 'bank') +
                '</span><small>' +
                esc(it.at) +
                '</small>'
              );
            })
            .join('') +
          '</div>'
        );
      };
      (d.minors || []).forEach(function (mi) {
        var ohs = Object.keys(mi.oh).map(function (k) {
            return mi.oh[k];
          }),
          tr = ohs.reduce(function (a, o) {
            return a + o.revenue;
          }, 0);
        h.push(
          '<tr><td><i class="sw" style="background:' +
            displayColor(mi.color || '#999', dark) +
            '"></i><b>' +
            esc(mi.name) +
            '</b> <small style="color:var(--text-muted)">' +
            esc(mi.full) +
            '</small></td><td>minor</td><td>—</td><td>' +
            (ohs.length
              ? esc(m(tr)) + ' <small style="color:var(--text-muted)">over ' + ohs.length + ' ORs</small>'
              : '—') +
            '</td><td style="text-align:left">' +
            tl(mi.owners) +
            '</td><td>' +
            (mi.closed
              ? '<span class="flat">closed after ' + esc(mi.lastSeen) + '</span>'
              : '<span class="st-good">active</span>') +
            '</td></tr>'
        );
      });
      (d.companies || []).forEach(function (c) {
        h.push(
          '<tr><td><b>' +
            esc(c.sym) +
            '</b> <small style="color:var(--text-muted)">' +
            esc(c.name) +
            '</small>' +
            (c.desc
              ? '<div class="cdesc">' + esc(c.desc.length > 260 ? c.desc.slice(0, 257) + '…' : c.desc) + '</div>'
              : '') +
            '</td><td>private</td><td>' +
            esc(m(c.value)) +
            '</td><td>' +
            (c.revenue ? esc(m(c.revenue)) + '/OR' : '—') +
            '</td><td style="text-align:left">' +
            tl(
              c.timeline.filter(function (x) {
                return x.owner !== 'closed';
              })
            ) +
            '</td><td>' +
            (c.closedAt
              ? '<span class="flat">closed ' + esc(c.closedAt) + '</span>'
              : '<span class="st-good">open</span>') +
            '</td></tr>'
        );
      });
      h.push(
        '</tbody></table></div><p class="sub" style="margin-top:6px">Minors also appear as dashed lines in the revenue chart.</p></section>'
      );
    }
    // Bank & depot
    // Tile manifest
    if (d.tiles && d.tiles.groups.length) {
      var TC = { yellow: '#f2d12e', green: '#5cae4a', brown: '#9b6b3d', gray: '#8c8c8c', grey: '#8c8c8c' };
      h.push(
        '<section class="card wide"><h2>Tile manifest</h2><p class="sub">Tiles left in the supply (left / total). ∞ = unlimited. Colours not yet allowed by the current phase are dimmed.</p>' +
          d.tiles.groups
            .map(function (gr) {
              return (
                '<div class="tg2' +
                (gr.available ? '' : ' na') +
                '"><div class="bl"><i class="sw" style="background:' +
                (TC[gr.color] || '#999') +
                '"></i><b>' +
                esc(gr.color) +
                '</b> · ' +
                gr.left +
                ' left' +
                (gr.available ? '' : ' · not yet available') +
                '</div><div class="tcs">' +
                gr.items
                  .map(function (o) {
                    return (
                      '<span class="tcp' +
                      (!o.unl && o.left === 0 ? ' z' : '') +
                      '" title="' +
                      esc('tile ' + o.name + ': ' + (o.unl ? 'unlimited' : o.left + ' of ' + o.total + ' left')) +
                      '">#' +
                      esc(o.name) +
                      ' <small style="color:var(--text-muted)">' +
                      (o.unl ? '∞' : o.left + '/' + o.total) +
                      '</small></span>'
                    );
                  })
                  .join('') +
                '</div></div>'
              );
            })
            .join('') +
          '</section>'
      );
    }
    // Data cards (0.15)
    var cModel = null,
      cChart = null;
    var AN = d.analysis,
      tkCol = {};
    (d.ticker || []).forEach(function (t9) {
      tkCol[t9.name] = t9.color;
    });
    if (AN) {
      var lnk = function (act) {
        return act > 0 && ST.origin
          ? ' <a class="gla" target="_blank" rel="noopener" href="' +
              esc(ST.origin + '/game/' + d.id + '?action=' + act) +
              '" title="Open the game on 18xx.games as it stood at this moment">↗</a>'
          : '';
      };
      var cs = function (c) {
        return '<i class="sw" style="background:' + displayColor(c || '#999', dark) + '"></i>';
      };
      if (AN.track.length) {
        h.push(
          '<section class="card wide"><h2>Track spending vs revenue</h2><p class="sub">What each company paid for tile lays and tokens, against the revenue it has run so far.</p><div class="tw"><table><thead><tr><th>Company</th><th>Tiles</th><th>Tile cost</th><th>Tokens</th><th>Token cost</th><th>Total spent</th><th>Revenue run</th><th>Revenue per 1 spent</th></tr></thead><tbody>' +
            AN.track
              .map(function (x) {
                var sp = x.tileCost + x.tokenCost,
                  col = tkCol[x.corp];
                return (
                  '<tr><td>' +
                  cs(col) +
                  '<b>' +
                  esc(x.corp) +
                  '</b></td><td>' +
                  x.tiles +
                  '</td><td>' +
                  (x.tileCost ? esc(m(x.tileCost)) : '—') +
                  '</td><td>' +
                  x.tokens +
                  '</td><td>' +
                  (x.tokenCost ? esc(m(x.tokenCost)) : '—') +
                  '</td><td>' +
                  (sp ? esc(m(sp)) : '—') +
                  '</td><td>' +
                  (x.rev
                    ? esc(m(x.rev)) + ' <small style="color:var(--text-muted)">in ' + x.runs + ' runs</small>'
                    : '—') +
                  '</td><td>' +
                  (sp && x.rev ? (x.rev / sp).toFixed(1) : '—') +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div><p class="sub" style="margin-top:6px">Costs come from the log lines; titles that do not print a cost for some placements show “—”.</p></section>'
        );
      }
      if (AN.money) {
        var SRC = [
          ['div', 'Dividends', '#3987e5'],
          ['priv', 'Private companies', '#e0a020'],
          ['sales', 'Share sales', '#4cc36b']
        ];
        var mxT = Math.max.apply(
          null,
          AN.money
            .map(function (pl) {
              return pl.div + pl.priv + pl.sales;
            })
            .concat([1])
        );
        h.push(
          '<section class="card wide"><h2>Where the money came from</h2><p class="sub">Cash each player has taken in so far, by source (cash paid for shares is not counted).</p>' +
            '<div class="dq" style="margin-bottom:8px">' +
            SRC.map(function (sc) {
              return '<span class="chip"><i class="sw" style="background:' + sc[2] + '"></i>' + sc[1] + '</span>';
            }).join('') +
            '</div><div class="mbars">' +
            AN.money
              .slice()
              .sort(function (a1, b1) {
                return b1.div + b1.priv + b1.sales - (a1.div + a1.priv + a1.sales);
              })
              .map(function (pl) {
                var tot = pl.div + pl.priv + pl.sales;
                return (
                  '<div class="mb' +
                  (me && pl.name === me ? ' merow' : '') +
                  '"><b>' +
                  esc(pl.name) +
                  '</b><div class="mbt"><div class="mbf" style="width:' +
                  ((tot / mxT) * 100).toFixed(1) +
                  '%">' +
                  SRC.map(function (sc) {
                    return pl[sc[0]]
                      ? '<i style="flex:' +
                          pl[sc[0]] +
                          ';background:' +
                          sc[2] +
                          '" title="' +
                          esc(
                            pl.name +
                              ': ' +
                              sc[1] +
                              ' ' +
                              m(pl[sc[0]]) +
                              ' (' +
                              Math.round((pl[sc[0]] / tot) * 100) +
                              '%)'
                          ) +
                          '"></i>'
                      : '';
                  }).join('') +
                  '</div></div><span class="mbn">' +
                  esc(m(tot)) +
                  '</span><span class="mbd">' +
                  SRC.map(function (sc) {
                    return pl[sc[0]] ? Math.round((pl[sc[0]] / tot) * 100) + '% ' + sc[1].toLowerCase() : '';
                  })
                    .filter(Boolean)
                    .join(' · ') +
                  '</span></div>'
                );
              })
              .join('') +
            '</div></section>'
        );
      }
      if (AN.val.length) {
        var trPrice = {};
        (d.trainGroups || []).forEach(function (gr) {
          (gr.names || []).forEach(function (nm) {
            trPrice[nm] = gr.price;
          });
        });
        var corpBy = {};
        d.corps.forEach(function (c) {
          corpBy[c.name] = c;
        });
        var bookOf = function (v) {
          var c = corpBy[v.corp];
          if (!c || c.closed) return null;
          var b = c.cash || 0;
          (c.trains || []).forEach(function (tr2) {
            b += trPrice[tr2.name] || 0;
          });
          var cap = v.price * (100 / (c.sharePct || 10));
          return { cap: cap, book: b, ratio: b > 0 ? cap / b : null };
        };
        h.push(
          '<section class="card wide"><h2>Valuation</h2><p class="sub">Share price against what each company paid per share in its last three runs. Payback = how many ORs of that payout it takes to earn the price back. Book = treasury cash plus its trains at list price; market value = price of all its shares.</p><div class="tw"><table><thead><tr><th>Company</th><th>Price</th><th>Last payouts per share</th><th>Yield per OR</th><th>Payback</th><th>Market value</th><th>Book</th><th>Value ÷ book</th></tr></thead><tbody>' +
            AN.val
              .map(function (v) {
                var bk = bookOf(v);
                return (
                  '<tr><td>' +
                  cs(v.color) +
                  '<b>' +
                  esc(v.corp) +
                  '</b></td><td>' +
                  esc(m(v.price)) +
                  '</td><td>' +
                  v.last
                    .map(function (x) {
                      return esc(m(x));
                    })
                    .join(' · ') +
                  '</td><td>' +
                  v.yld.toFixed(1) +
                  '%</td><td>' +
                  (v.payback ? v.payback.toFixed(1) + ' ORs' : '—') +
                  '</td><td>' +
                  (bk ? esc(m(Math.round(bk.cap))) : '—') +
                  '</td><td>' +
                  (bk ? esc(m(Math.round(bk.book))) : '—') +
                  '</td><td>' +
                  (bk && bk.ratio ? bk.ratio.toFixed(1) + '×' : '—') +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div></section>'
        );
      }
      if (AN.trains) {
        var spent = AN.trains.reduce(function (a, x) {
            return a + x.price;
          }, 0),
          inter = AN.trains.filter(function (x) {
            return !x.depot;
          });
        h.push(
          '<section class="card wide"><h2>Train purchases</h2><p class="sub">' +
            AN.trains.length +
            ' purchases, ' +
            esc(m(spent)) +
            ' in total' +
            (inter.length ? ', ' + inter.length + ' between companies' : '') +
            '. “vs depot” compares with the first depot price paid for the same train.</p><div class="tw" style="max-height:340px;overflow-y:auto"><table><thead><tr><th>When</th><th>Buyer</th><th>Train</th><th>Paid</th><th>From</th><th>vs depot</th></tr></thead><tbody>' +
            AN.trains
              .slice()
              .reverse()
              .map(function (x) {
                var dl = x.list != null ? x.price - x.list : null;
                return (
                  '<tr><td style="text-align:left">' +
                  esc(x.round.replace(/^Operating Round/, 'OR').replace(/^Stock Round/, 'SR')) +
                  lnk(x.id) +
                  '</td><td><b>' +
                  esc(x.buyer) +
                  '</b></td><td>' +
                  trSw(d, x.train) +
                  esc(x.train) +
                  '</td><td>' +
                  esc(m(x.price)) +
                  '</td><td>' +
                  esc(x.from) +
                  '</td><td>' +
                  (dl == null
                    ? '—'
                    : dl === 0
                      ? 'list price'
                      : '<span class="' +
                        (dl > 0 ? 'st-warn' : 'st-good') +
                        '">' +
                        (dl > 0 ? '+' : '−') +
                        esc(m(Math.abs(dl))) +
                        '</span>') +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div></section>'
        );
      }
      if (AN.moments.length) {
        h.push(
          '<section class="card wide"><h2>Key moments</h2><p class="sub">Lead changes, the biggest swings in player value, price crashes, closures, each company’s first token and the best single run. ↗ opens the game at that moment.</p><ul class="kml">' +
            AN.moments
              .slice(0, ST.kmAll ? 999 : 14)
              .map(function (x) {
                return (
                  '<li><span class="kmi">' +
                  ({ lead: '👑', gain: '📈', loss: '📉', run: '🚂', crash: '💥', close: '🔚', token: '🔘' }[x.kind] ||
                    '•') +
                  '</span> ' +
                  esc(x.text) +
                  lnk(x.act) +
                  (d.replay && x.f >= 0 && x.f < d.replay.labels.length
                    ? ' <button class="lnk km-rp" data-f="' +
                      x.f +
                      '" title="Show this moment in the Replay">▶ replay</button>'
                    : '') +
                  '</li>'
                );
              })
              .join('') +
            '</ul>' +
            (AN.moments.length > 14
              ? '<button class="lnk" id="km-all">' +
                (ST.kmAll ? 'show fewer' : 'show all ' + AN.moments.length) +
                '</button>'
              : '') +
            '</section>'
        );
      }
      if (AN.range) {
        var RG = AN.range,
          cellR = function (v, r) {
            return esc(m(Math.round(v))) + ' <small style="color:var(--text-muted)">#' + r + '</small>';
          };
        h.push(
          '<section class="card wide"><h2>Score range</h2><p class="sub">Player value if the game ended now, and three rough scenarios after ' +
            RG.n +
            ' more ORs' +
            (RG.fromBank ? ' (the bank estimate)' : '') +
            ': cautious (each player’s smallest recent gain per OR), current pace (the average) and best case (the largest). Not a forecast.</p><div class="tw"><table><thead><tr><th>Player</th><th>Now</th><th>Cautious</th><th>Current pace</th><th>Best case</th></tr></thead><tbody>' +
            RG.rows
              .slice()
              .sort(function (a, b) {
                return b.now - a.now;
              })
              .map(function (r) {
                return (
                  '<tr' +
                  (me && r.name === me ? ' class="merow"' : '') +
                  '><td><b>' +
                  esc(r.name) +
                  '</b></td><td>' +
                  cellR(r.now, r.r_now) +
                  '</td><td>' +
                  cellR(r.low, r.r_low) +
                  '</td><td>' +
                  cellR(r.mid, r.r_mid) +
                  '</td><td>' +
                  cellR(r.high, r.r_high) +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div></section>'
        );
      }
    }
    // 0.18 cards: withholding, train timing, badges
    if (d.corps && d.corps.length && d.valueHistory.labels.length > 2) {
      var avg = function (a) {
        return a.length
          ? a.reduce(function (x, y) {
              return x + y;
            }, 0) / a.length
          : null;
      };
      var sgn = function (v) {
        return v == null ? '—' : (v >= 0 ? '+' : '−') + esc(m(Math.abs(Math.round(v))));
      };
      var whRows = [];
      d.corps.forEach(function (c) {
        if (!c.oh || !c.oh.length) return;
        var ps = null;
        d.prices.series.forEach(function (sx) {
          if (sx.name === c.name) ps = sx;
        });
        var Wn = { n: 0, rev: 0, mv: [], run: 0, best: 0 },
          Pn = { n: 0, mv: [] };
        c.oh.forEach(function (o) {
          var i = d.prices.labels.indexOf(o.label),
            mv =
              ps && i > 0 && ps.values[i] != null && ps.values[i - 1] != null ? ps.values[i] - ps.values[i - 1] : null;
          if (o.kind === 'withhold' && o.revenue > 0) {
            Wn.n++;
            Wn.rev += o.revenue;
            if (mv != null) Wn.mv.push(mv);
            Wn.run++;
            if (Wn.run > Wn.best) Wn.best = Wn.run;
          } else if (o.kind === 'payout' || o.kind === 'half') {
            Pn.n++;
            if (mv != null) Pn.mv.push(mv);
            Wn.run = 0;
          } else Wn.run = 0;
        });
        if (Wn.n) whRows.push({ corp: c.name, pres: c.president, color: c.color, W: Wn, P: Pn });
      });
      if (whRows.length) {
        h.push(
          '<section class="card wide"><h2>Withholding vs paying out</h2><p class="sub">Each time a company kept its revenue instead of paying it out, and how its share price moved in those rounds compared with the rounds it paid. Price moves include everything that happened that round, not only the dividend.</p><div class="tw"><table class="tight"><thead><tr><th>Company</th><th>President</th><th>Withheld</th><th>Revenue kept</th><th>Longest streak</th><th title="Average share price move in rounds it withheld">Avg move withholding</th><th title="Average share price move in rounds it paid out">Avg move paying</th></tr></thead><tbody>' +
            whRows
              .sort(function (a, b) {
                return b.W.rev - a.W.rev;
              })
              .map(function (x) {
                return (
                  '<tr><td>' +
                  cs(x.color) +
                  '<b>' +
                  esc(x.corp) +
                  '</b></td><td>' +
                  esc(x.pres || '') +
                  '</td><td>' +
                  x.W.n +
                  ' of ' +
                  (x.W.n + x.P.n) +
                  ' ORs</td><td>' +
                  esc(m(x.W.rev)) +
                  '</td><td>' +
                  x.W.best +
                  '</td><td>' +
                  sgn(avg(x.W.mv)) +
                  '</td><td>' +
                  sgn(avg(x.P.mv)) +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div></section>'
        );
      }
      // withholds in detail: what a payout would have given each shareholder
      if (AN && AN.withholds && AN.withholds.length) {
        var wdHtml =
          '<section class="card wide"><h2>Withholds in detail</h2><p class="sub">Each time revenue was kept, what paying it out would have given each shareholder, using who held shares in that round. Shares in the company’s own treasury would have paid the company.</p><div class="tw" style="max-height:340px;overflow-y:auto"><table><thead><tr><th>When</th><th>Company</th><th>Revenue kept</th><th style="text-align:left">A payout would have given</th></tr></thead><tbody>' +
          AN.withholds
            .slice()
            .reverse()
            .map(function (x) {
              return (
                '<tr><td style="text-align:left">' +
                esc(x.label) +
                '</td><td>' +
                cs(tkCol[x.corp]) +
                '<b>' +
                esc(x.corp) +
                '</b></td><td>' +
                esc(m(x.rev)) +
                '</td><td style="text-align:left;white-space:normal"><small>' +
                Object.keys(x.gets)
                  .sort(function (a, b) {
                    return x.gets[b] - x.gets[a];
                  })
                  .map(function (n) {
                    return (
                      '<span' +
                      (me && n === me ? ' class="mename"' : '') +
                      '>' +
                      esc(n) +
                      ' ' +
                      esc(m(x.gets[n])) +
                      '</span>'
                    );
                  })
                  .join(' · ') +
                '</small></td></tr>'
              );
            })
            .join('') +
          '</tbody></table></div></section>';
        h.push(wdHtml);
      }
      // train timing
      var AN2 = d.analysis,
        corpPres = {},
        mapLab = function (lab) {
          return String(lab)
            .replace(/^Operating Round /, 'OR ')
            .replace(/^Stock Round /, 'SR ')
            .replace(/ \(of \d+\)$/, '');
        };
      d.corps.forEach(function (c) {
        corpPres[c.name] = c;
      });
      var noRun = {};
      (d.routes || []).forEach(function (R) {
        R.corps.forEach(function (c) {
          if (!c.trains.length && /does not run/.test(c.kind || '')) noRun[c.corp] = (noRun[c.corp] || 0) + 1;
        });
      });
      if (AN2 && AN2.trains && AN2.trains.length) {
        var byCo = {},
          nLab = Math.max(d.valueHistory.labels.length - 1, 1),
          pl = {};
        d.players.forEach(function (p) {
          pl[p.name] = { name: p.name, cos: {}, bought: 0, spent: 0, first: null };
        });
        AN2.trains.forEach(function (x) {
          var lab = mapLab(x.round),
            li = d.valueHistory.labels.indexOf(lab),
            pc = li < 0 ? null : Math.round((li / nLab) * 100),
            who = x.pres || (corpPres[x.buyer] && corpPres[x.buyer].president) || '';
          var o = byCo[x.buyer] || (byCo[x.buyer] = { buys: [], spent: 0 });
          o.buys.push({ lab: lab, train: x.train, price: x.price, pc: pc, who: who });
          o.spent += x.price;
          var pr = pl[who];
          if (pr) {
            pr.cos[x.buyer] = 1;
            pr.bought++;
            pr.spent += x.price;
            if (pc != null && (pr.first == null || pc < pr.first)) pr.first = pc;
          }
        });
        var heldBy = {};
        d.corps.forEach(function (c) {
          if (c.president) heldBy[c.president] = (heldBy[c.president] || 0) + c.trains.length;
        });
        var coRows = Object.keys(byCo)
          .filter(function (n) {
            return corpPres[n];
          })
          .map(function (n) {
            var c = corpPres[n];
            return {
              name: n,
              color: c.color,
              pres: c.president,
              o: byCo[n],
              held: c.trains.length,
              norun: noRun[n] || 0
            };
          });
        h.push(
          '<section class="card wide"><h2>Train timing</h2><p class="sub">Who bought trains and when, counted for whoever presided over the company at the time of each purchase. Percentages show how far through the game each first purchase happened' +
            (d.trainLimit ? '; the current limit is ' + esc(String(d.trainLimit)) + ' trains per company' : '') +
            '.</p><div class="tw"><table><thead><tr><th>Player</th><th>Companies</th><th>Trains bought</th><th>Spent</th><th>First train at</th><th>Trains held now</th></tr></thead><tbody>' +
            Object.keys(pl)
              .map(function (k) {
                return pl[k];
              })
              .filter(function (x) {
                return x.bought;
              })
              .sort(function (a, b) {
                return b.spent - a.spent;
              })
              .map(function (x) {
                return (
                  '<tr' +
                  (me && x.name === me ? ' class="merow"' : '') +
                  '><td><b>' +
                  esc(x.name) +
                  '</b></td><td>' +
                  Object.keys(x.cos).length +
                  '</td><td>' +
                  x.bought +
                  '</td><td>' +
                  esc(m(x.spent)) +
                  '</td><td>' +
                  (x.first != null ? x.first + '%' : '—') +
                  '</td><td>' +
                  (heldBy[x.name] || 0) +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div><div class="tw" style="margin-top:10px"><table><thead><tr><th>Company</th><th>President now</th><th style="text-align:left">Purchases (round, train, price, bought under)</th><th>Held now</th><th>ORs with no run</th></tr></thead><tbody>' +
            coRows
              .sort(function (a, b) {
                return b.o.spent - a.o.spent;
              })
              .map(function (x) {
                return (
                  '<tr><td>' +
                  cs(x.color) +
                  '<b>' +
                  esc(x.name) +
                  '</b></td><td>' +
                  esc(x.pres || '') +
                  '</td><td style="text-align:left;white-space:normal">' +
                  x.o.buys
                    .map(function (b2) {
                      return (
                        esc(b2.lab) +
                        ' · ' +
                        trSw(d, b2.train) +
                        esc(b2.train) +
                        ' · ' +
                        esc(m(b2.price)) +
                        (b2.who && b2.who !== x.pres ? ' · ' + esc(b2.who) : '')
                      );
                    })
                    .join('<br>') +
                  '</td><td>' +
                  x.held +
                  '</td><td>' +
                  (x.norun || '—') +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div></section>'
        );
      }
      // badges: only where there is a clear winner; the runner-up is shown too
      var badges = [],
        VH = d.valueHistory,
        nf = VH.labels.length,
        fmtM = function (v) {
          return m(v);
        };
      var metricBadge = function (emoji, title, map, fmt, detail) {
        var ks = Object.keys(map)
          .filter(function (k) {
            return map[k] > 0;
          })
          .sort(function (a, b) {
            return map[b] - map[a];
          });
        if (!ks.length || (ks.length > 1 && map[ks[1]] === map[ks[0]])) return;
        badges.push([
          emoji,
          title,
          ks[0],
          detail(map[ks[0]]),
          ks.length > 1 ? 'runner-up: ' + ks[1] + ' (' + fmt(map[ks[1]]) + ')' : ''
        ]);
      };
      var finalRank = d.players.slice().sort(function (a, b) {
        return b.value - a.value;
      });
      var deficit = d.players.map(function (p, i) {
        var mx = 0;
        for (var f4 = 0; f4 < nf; f4++) {
          var best4 = -Infinity;
          VH.series.forEach(function (sx) {
            if (sx[f4] != null && sx[f4] > best4) best4 = sx[f4];
          });
          if (VH.series[i][f4] != null) mx = Math.max(mx, best4 - VH.series[i][f4]);
        }
        return mx;
      });
      var leader0 = finalRank[0],
        li0 = d.players.indexOf(leader0);
      if (leader0 && deficit[li0] > 0)
        badges.push([
          '🧗',
          'Biggest comeback',
          leader0.name,
          'was ' + m(deficit[li0]) + ' behind the leader at the lowest point and is now first',
          ''
        ]);
      var lead = {};
      for (var f5 = 1; f5 < nf; f5++) {
        var bi = -1,
          bv = -Infinity;
        VH.series.forEach(function (sx, i) {
          if (sx[f5] != null && sx[f5] > bv) {
            bv = sx[f5];
            bi = i;
          }
        });
        if (bi >= 0) lead[d.players[bi].name] = (lead[d.players[bi].name] || 0) + 1;
      }
      metricBadge('👑', 'Most time in the lead', lead, String, function (v) {
        return 'led in ' + v + ' of ' + (nf - 1) + ' rounds';
      });
      if (AN2 && AN2.money) {
        var dv = {},
          sl = {};
        AN2.money.forEach(function (x) {
          dv[x.name] = x.div;
          sl[x.name] = x.sales;
        });
        metricBadge('💰', 'Dividend king', dv, fmtM, function (v) {
          return 'took in ' + m(v) + ' in dividends';
        });
        metricBadge('🏦', 'Biggest seller', sl, fmtM, function (v) {
          return 'raised ' + m(v) + ' from selling shares';
        });
      }
      var wk = {};
      whRows.forEach(function (x) {
        if (x.pres) wk[x.pres] = Math.max(wk[x.pres] || 0, x.W.best);
      });
      metricBadge('🛑', 'Longest withhold streak', wk, String, function (v) {
        return 'kept a company’s revenue ' + v + ' ORs in a row';
      });
      var br = {};
      (d.routes || []).forEach(function (R) {
        R.corps.forEach(function (c) {
          var pr = corpPres[c.corp] && corpPres[c.corp].president;
          if (pr && c.trains.length && c.totalN != null) br[pr] = Math.max(br[pr] || 0, c.totalN);
        });
      });
      metricBadge('🚂', 'Best single run', br, fmtM, function (v) {
        return 'one company run earned ' + m(v);
      });
      var sp2 = {};
      if (AN2 && AN2.trains)
        AN2.trains.forEach(function (x) {
          var nm = x.pres || (corpPres[x.buyer] && corpPres[x.buyer].president);
          if (nm) sp2[nm] = (sp2[nm] || 0) + x.price;
        });
      metricBadge('🔧', 'Train baron', sp2, fmtM, function (v) {
        return 'spent ' + m(v) + ' on trains as a president';
      });
      ST.badgesFor = { id: d.id, list: badges };
      if (badges.length)
        h.push(
          '<section class="card wide"><h2>Badges</h2><p class="sub">Just for fun, worked out from this game’s data. A badge only appears when there is a clear winner.</p><div class="badges">' +
            badges
              .map(function (b3) {
                return (
                  '<div class="bdg"><span class="bi">' +
                  b3[0] +
                  '</span><div><b>' +
                  esc(b3[1]) +
                  '</b><br><span class="bn">' +
                  esc(b3[2]) +
                  '</span><br><small style="color:var(--text-muted)">' +
                  esc(b3[3]) +
                  (b3[4] ? '<br>' + esc(b3[4]) : '') +
                  '</small></div></div>'
                );
              })
              .join('') +
            '</div></section>'
        );
      // dividend decisions in hindsight (an estimate)
      if (AN && AN.withholds && AN.withholds.length) {
        var pmean = {};
        whRows.forEach(function (x) {
          pmean[x.corp] = avg(x.P.mv);
        });
        var hs = AN.withholds
          .map(function (x) {
            var c = corpPres[x.corp],
              ps = null;
            d.prices.series.forEach(function (sx) {
              if (sx.name === x.corp) ps = sx;
            });
            var i = d.prices.labels.indexOf(x.label),
              mv =
                ps && i > 0 && ps.values[i] != null && ps.values[i - 1] != null
                  ? ps.values[i] - ps.values[i - 1]
                  : null;
            var pm = pmean[x.corp],
              pc = x.pres && x.pcts[x.pres],
              shares = c && pc ? pc / (c.sharePct || 10) : 0;
            var eff =
              mv != null && pm != null && shares ? Math.round(shares * (mv - pm) - (x.gets[x.pres] || 0)) : null;
            return { x: x, mv: mv, pm: pm, eff: eff };
          })
          .filter(function (r) {
            return r.eff != null;
          });
        if (hs.length)
          h.push(
            '<section class="card wide"><h2>Dividend decisions in hindsight</h2><p class="sub">An estimate for each withhold: what the president gave up in dividends, against how much better the share price did than it typically did when that company paid out. A positive number suggests withholding paid off. It assumes the price would have moved as it usually did after a payout, so treat it as a hint.</p><div class="tw"><table><thead><tr><th>When</th><th>Company</th><th>President</th><th>Kept</th><th>Price move</th><th>Usual move after a payout</th><th>Estimated effect for the president</th></tr></thead><tbody>' +
              hs
                .slice()
                .reverse()
                .map(function (r) {
                  return (
                    '<tr><td style="text-align:left">' +
                    esc(r.x.label) +
                    '</td><td>' +
                    cs(tkCol[r.x.corp]) +
                    '<b>' +
                    esc(r.x.corp) +
                    '</b></td><td>' +
                    esc(r.x.pres) +
                    '</td><td>' +
                    esc(m(r.x.rev)) +
                    '</td><td>' +
                    sgn(r.mv) +
                    '</td><td>' +
                    sgn(r.pm) +
                    '</td><td><span class="' +
                    (r.eff >= 0 ? 'st-good' : 'st-warn') +
                    '">' +
                    sgn(r.eff) +
                    '</span></td></tr>'
                  );
                })
                .join('') +
              '</tbody></table></div></section>'
          );
      }
      // share-sale timing
      if (AN && AN.sales && AN.sales.length) {
        var lastF = d.prices.labels.length - 1,
          sRows = [],
          sPl = {};
        AN.sales.forEach(function (x) {
          var ps = null;
          d.prices.series.forEach(function (sx) {
            if (sx.name === x.corp) ps = sx;
          });
          var i = d.prices.labels.indexOf(mapLab(x.round));
          if (!ps || i < 0) return;
          var j = Math.min(i + 6, lastF),
            later = ps.values[j];
          if (later == null) return;
          var diff = Math.round((later - x.per) * x.n);
          sRows.push({ x: x, later: later, lab: d.prices.labels[j], diff: diff });
          sPl[x.who] = (sPl[x.who] || 0) + diff;
        });
        if (sRows.length)
          h.push(
            '<section class="card wide"><h2>Share-sale timing</h2><p class="sub">Each sale: what you got per share, and the price six rounds later (or at the end if sooner). A positive difference means the shares were worth more later, so selling early cost you that much (a negative one means the sale was well timed). Proceeds are what the engine logged, after any price drop.</p>' +
              '<div class="tw"><table><thead><tr><th>Player</th><th>Net over all sales</th></tr></thead><tbody>' +
              Object.keys(sPl)
                .sort(function (a, b) {
                  return sPl[a] - sPl[b];
                })
                .map(function (n) {
                  return (
                    '<tr' +
                    (me && n === me ? ' class="merow"' : '') +
                    '><td><b>' +
                    esc(n) +
                    '</b></td><td><span class="' +
                    (sPl[n] <= 0 ? 'st-good' : 'st-warn') +
                    '">' +
                    sgn(sPl[n]) +
                    '</span> <small style="color:var(--text-muted)">' +
                    (sPl[n] <= 0 ? 'sold well' : 'sold too early') +
                    '</small></td></tr>'
                  );
                })
                .join('') +
              '</tbody></table></div>' +
              '<div class="tw" style="margin-top:10px;max-height:340px;overflow-y:auto"><table><thead><tr><th>When</th><th>Player</th><th>Company</th><th>Shares</th><th>Sold at (per share)</th><th>Price later</th><th>Difference</th></tr></thead><tbody>' +
              sRows
                .slice()
                .reverse()
                .map(function (r) {
                  return (
                    '<tr><td style="text-align:left">' +
                    esc(mapLab(r.x.round)) +
                    '</td><td><b>' +
                    esc(r.x.who) +
                    '</b></td><td>' +
                    cs(tkCol[r.x.corp]) +
                    esc(r.x.corp) +
                    '</td><td>' +
                    r.x.n +
                    '</td><td>' +
                    esc(m(Math.round(r.x.per))) +
                    '</td><td>' +
                    esc(m(r.later)) +
                    ' <small style="color:var(--text-muted)">' +
                    esc(r.lab) +
                    '</small></td><td><span class="' +
                    (r.diff <= 0 ? 'st-good' : 'st-warn') +
                    '">' +
                    sgn(r.diff) +
                    '</span></td></tr>'
                  );
                })
                .join('') +
              '</tbody></table></div></section>'
          );
      }
      // route mistakes (needs the route checks in Routes & revenue)
      if (d.routes && d.routes.length) {
        var SMr = rtSummary(d),
          mist = {};
        d.routes.forEach(function (R) {
          R.corps.forEach(function (c) {
            if (!c.act || !c.trains.length) return;
            var r = ST.rtBest && ST.rtBest[d.id + '|' + c.corp + '|' + c.act];
            if (!r || r.s !== 'ok') return;
            var act = runActual(c),
              pr = corpPres[c.corp] && corpPres[c.corp].president;
            if (!pr) return;
            var o = mist[pr] || (mist[pr] = { runs: 0, gap: 0, short: 0, worst: null });
            o.runs++;
            if (r.best > act) {
              o.short++;
              o.gap += r.best - act;
              if (!o.worst || r.best - act > o.worst.gap)
                o.worst = {
                  gap: r.best - act,
                  corp: c.corp,
                  label: R.label.replace(/^Operating Round /, 'OR ').replace(/ \(of \d+\)$/, '')
                };
            }
          });
        });
        h.push(
          '<section class="card wide"><h2>Route mistakes</h2>' +
            (SMr.n
              ? '<p class="sub">Runs that earned less than the best the engine’s auto-router found, per player (for whoever presides over the company now). ' +
                SMr.n +
                ' of ' +
                SMr.tot +
                ' runs checked.</p><div class="tw"><table><thead><tr><th>Player</th><th>Runs checked</th><th>Below the best</th><th>Money missed</th><th>Worst miss</th></tr></thead><tbody>' +
                Object.keys(mist)
                  .sort(function (a, b) {
                    return mist[b].gap - mist[a].gap;
                  })
                  .map(function (n) {
                    var o = mist[n];
                    return (
                      '<tr' +
                      (me && n === me ? ' class="merow"' : '') +
                      '><td><b>' +
                      esc(n) +
                      '</b></td><td>' +
                      o.runs +
                      '</td><td>' +
                      o.short +
                      '</td><td>' +
                      (o.gap ? '<span class="st-warn">' + esc(m(o.gap)) + '</span>' : '—') +
                      '</td><td>' +
                      (o.worst
                        ? esc(o.worst.corp) + ' ' + esc(o.worst.label) + ' (−' + esc(m(o.worst.gap)) + ')'
                        : '—') +
                      '</td></tr>'
                    );
                  })
                  .join('') +
                '</tbody></table></div>'
              : '<p class="sub">No runs checked yet. Open <b>Routes &amp; revenue</b> and press <i>check the whole game</i>; the results then show up here per player.</p>') +
            '</section>'
        );
      }
      // post-game report
      var rp = [],
        standL = finalRank.map(function (p, i) {
          return i + 1 + '. ' + p.name + ' ' + m(p.value);
        });
      var lc = 0,
        prevLd = -1;
      for (var f6 = 0; f6 < nf; f6++) {
        var bj = -1,
          bw = -Infinity;
        VH.series.forEach(function (sx, i) {
          if (sx[f6] != null && sx[f6] > bw) {
            bw = sx[f6];
            bj = i;
          }
        });
        if (prevLd >= 0 && bj !== prevLd) lc++;
        prevLd = bj;
      }
      rp.push(d.title + (privacyOn() ? '' : ' #' + d.id) + (d.finished ? ' (finished)' : ' (' + d.roundLabel + ')'));
      if (finalRank.length > 1)
        rp.push(
          (d.finished ? finalRank[0].name + ' won with ' : finalRank[0].name + ' leads with ') +
            m(finalRank[0].value) +
            ', ' +
            m(finalRank[0].value - finalRank[1].value) +
            ' ahead of ' +
            finalRank[1].name +
            '.'
        );
      rp.push('Standings: ' + standL.join(', '));
      rp.push('The lead changed hands ' + lc + ' time' + (lc === 1 ? '' : 's') + '.');
      if (AN && AN.moments) {
        var sw = AN.moments
          .filter(function (x) {
            return x.kind === 'gain';
          })
          .sort(function (a, b) {
            return b.amt - a.amt;
          })[0];
        if (sw) rp.push('Biggest swing: ' + sw.text + '.');
      }
      badges.forEach(function (b4) {
        rp.push(b4[0] + ' ' + b4[1] + ': ' + b4[2] + ' (' + b4[3] + ')');
      });
      h.push(
        '<section class="card wide"><h2>Post-game report</h2><p class="sub">A short summary you can paste into chat.</p><ul class="kml">' +
          rp
            .map(function (l) {
              return '<li>' + esc(l) + '</li>';
            })
            .join('') +
          '</ul><button class="lnk" id="pg-copy">copy as text</button></section>'
      );
      ST.reportText = rp.join('\n') + '\n(18xx-JNNstats)';
    }
    // Compare with another game of the same title
    if (d.valueHistory.labels.length > 1 && !d.tt) {
      var CM = ST.cmp && ST.cmp.gid === d.id ? ST.cmp : null,
        cmBody = '';
      cModel = null;
      cChart = null;
      if (CM && CM.items && CM.items.length) {
        var games = [{ id: d.id, d2: d, facts: cmpFacts(d) }].concat(
            CM.items.map(function (x) {
              return { id: x.id, d2: x.d2, facts: x.facts };
            })
          ),
          pts = [];
        for (var pq = 0; pq <= 20; pq++) pts.push(pq / 20);
        var names = [];
        games.forEach(function (gm2) {
          gm2.d2.players.forEach(function (p) {
            if (names.indexOf(p.name) < 0) names.push(p.name);
          });
        });
        var colOf = {};
        d.players.forEach(function (p) {
          colOf[p.name] = pal[p.idx % pal.length];
        });
        var cntG = function (nm) {
            return games.filter(function (gm2) {
              return gm2.d2.players.some(function (p) {
                return p.name === nm;
              });
            }).length;
          },
          focus =
            me && cntG(me) === games.length
              ? me
              : names.slice().sort(function (x, y) {
                  return cntG(y) - cntG(x);
                })[0],
          ser = [];
        var sample = function (v, q) {
          return v[Math.round(q * (v.length - 1))];
        };
        if (games.length === 2) {
          games.forEach(function (gm2, gi) {
            gm2.d2.players.forEach(function (p, i) {
              var c2 = colOf[p.name] || pal[(p.idx + d.players.length) % pal.length];
              ser.push({
                name: p.name + ' · ' + gidTxt(gm2.id),
                color: c2,
                dashed: gi > 0,
                values: pts.map(function (q) {
                  return sample(gm2.d2.valueHistory.series[i], q);
                })
              });
            });
          });
        } else {
          games.forEach(function (gm2, gi) {
            gm2.d2.players.forEach(function (p, i) {
              if (p.name !== focus) return;
              ser.push({
                name: p.name + ' · ' + gidTxt(gm2.id),
                color: pal[gi % pal.length],
                dashed: gi > 0,
                values: pts.map(function (q) {
                  return sample(gm2.d2.valueHistory.series[i], q);
                })
              });
            });
          });
        }
        cModel = {
          labels: pts.map(function (q) {
            return Math.round(q * 100) + '%';
          }),
          fmt: m,
          series: ser
        };
        cChart = lineChart(cModel, { title: 'Player value, compared games', dark: dark });
        var rank = function (arr, nm) {
          var o = arr.slice().sort(function (a1, b1) {
            return b1.value - a1.value;
          });
          for (var z = 0; z < o.length; z++) if (o[z].name === nm) return z + 1;
          return null;
        };
        var val = function (arr, nm) {
          for (var z = 0; z < arr.length; z++) if (arr[z].name === nm) return arr[z].value;
          return null;
        };
        var cell = function (arr, nm) {
          var v = val(arr, nm);
          return v == null
            ? '<span style="color:var(--text-muted)">did not play</span>'
            : esc(m(v)) + ' <small style="color:var(--text-muted)">#' + rank(arr, nm) + '</small>';
        };
        var playRows = names
          .map(function (nm) {
            var a1 = val(d.players, nm),
              last = null;
            games.slice(1).forEach(function (gm2) {
              var v = val(gm2.d2.players, nm);
              if (v != null) last = v;
            });
            return (
              '<tr><td><b>' +
              esc(nm) +
              '</b></td>' +
              games
                .map(function (gm2) {
                  return '<td>' + cell(gm2.d2.players, nm) + '</td>';
                })
                .join('') +
              '<td>' +
              (a1 != null && last != null
                ? '<span class="' +
                  (a1 - last >= 0 ? 'st-good' : 'st-warn') +
                  '">' +
                  (a1 - last >= 0 ? '+' : '−') +
                  esc(m(Math.abs(a1 - last))) +
                  '</span>'
                : '—') +
              '</td></tr>'
            );
          })
          .join('');
        var fm = function (o) {
          return o
            ? esc(o.label) + (o.pct != null ? ' <small style="color:var(--text-muted)">' + o.pct + '%</small>' : '')
            : '—';
        };
        var mrow = function (k, vals) {
          return (
            '<tr><td style="text-align:left">' +
            esc(k) +
            '</td>' +
            vals
              .map(function (v) {
                return '<td>' + v + '</td>';
              })
              .join('') +
            '</tr>'
          );
        };
        var tn = [],
          pn = [];
        games.forEach(function (gm2) {
          gm2.facts.trainOrder.forEach(function (x) {
            if (tn.indexOf(x) < 0) tn.push(x);
          });
          gm2.facts.phases.forEach(function (x) {
            if (pn.indexOf(x.name) < 0) pn.push(x.name);
          });
        });
        var ph = function (f, nm) {
          for (var z = 0; z < f.phases.length; z++) if (f.phases[z].name === nm) return f.phases[z];
          return null;
        };
        var st = function (dd) {
          return dd.finished ? 'finished' : esc(dd.roundLabel);
        };
        var F = function (fn) {
          return games.map(function (gm2) {
            return fn(gm2.facts, gm2);
          });
        };
        cmBody =
          '<p class="sub">This game <b>' +
          esc(gidTxt(d.id)) +
          '</b> (solid) against ' +
          CM.items
            .map(function (x) {
              return '<b>' + esc(gidTxt(x.id)) + '</b>';
            })
            .join(', ') +
          ' (dashed). Lines are lined up by how far through each game they are.' +
          (games.length > 2
            ? ' With several games the chart shows one player, <b>' + esc(focus) + '</b>, in each game.'
            : '') +
          '</p>' +
          '<div class="tw"><table><thead><tr><th>Player</th>' +
          games
            .map(function (gm2) {
              return '<th>' + esc(gidTxt(gm2.id)) + ' (' + st(gm2.d2) + ')</th>';
            })
            .join('') +
          '<th>This game vs latest other</th></tr></thead><tbody>' +
          playRows +
          '</tbody></table></div>' +
          legend(cModel.series, dark) +
          '<div class="chart" id="c-cmp">' +
          cChart.svg +
          '<div class="tip"></div></div>' +
          '<h3 style="font-size:12px;margin:12px 0 4px">How the games ran</h3><div class="tw"><table><thead><tr><th>&nbsp;</th>' +
          games
            .map(function (gm2) {
              return '<th>' + esc(gidTxt(gm2.id)) + '</th>';
            })
            .join('') +
          '</tr></thead><tbody>' +
          mrow(
            'Operating rounds',
            F(function (f) {
              return f.ors;
            })
          ) +
          mrow(
            'Companies',
            F(function (f) {
              return f.companies;
            })
          ) +
          mrow(
            'Revenue run, all companies',
            F(function (f) {
              return esc(m(f.runRev));
            })
          ) +
          mrow(
            'Paid out to players as dividends',
            F(function (f) {
              return esc(m(f.divs));
            })
          ) +
          mrow(
            'Spent on trains',
            F(function (f) {
              return esc(m(f.trainSpend));
            })
          ) +
          mrow(
            'Trains bought between companies',
            F(function (f) {
              return f.inter;
            })
          ) +
          (games.some(function (gm2) {
            return gm2.facts.tileSpend;
          })
            ? mrow(
                'Spent on tile lays',
                F(function (f) {
                  return esc(m(f.tileSpend));
                })
              )
            : '') +
          mrow(
            'Tokens placed',
            F(function (f) {
              return f.tokens;
            })
          ) +
          pn
            .map(function (nm) {
              return mrow(
                'Phase ' + nm + ' begins',
                F(function (f) {
                  return fm(ph(f, nm));
                })
              );
            })
            .join('') +
          tn
            .map(function (nm) {
              return mrow(
                'First ' + nm + ' train bought',
                F(function (f) {
                  return fm(f.trains[nm]);
                })
              );
            })
            .join('') +
          '</tbody></table></div><p class="sub" style="margin-top:6px">Percentages show how far through the game it happened. A game that is still running is compared as far as it has got.</p>';
      }
      h.push(
        '<section class="card wide"><h2>Compare with another game</h2><p class="sub">Type the number of one to three other games of the same title (and engine version), separated by spaces or commas, to see how they went, for example to follow your progress against the same friends.</p>' +
          '<div class="tb"><input id="cmp-id" placeholder="game numbers" value="' +
          esc(ST.cmpTxt || (CM && CM.ids && CM.ids.join(' ')) || '') +
          '" style="font:inherit;font-size:13px;padding:4px 8px;border:1px solid var(--border);border-radius:6px;background:var(--surface-0);color:var(--text-primary);width:190px"><button id="cmp-go" class="ib">Compare</button>' +
          (CM && CM.items && CM.items.length
            ? '<button id="cmp-x" class="ib" title="Remove the comparison">Clear</button>'
            : '') +
          '</div>' +
          (CM && CM.busy
            ? '<p class="sub" style="margin:8px 0 0">' + esc(CM.msg) + '</p>'
            : CM && CM.msg
              ? '<p class="sub" style="margin:8px 0 0">' + esc(CM.msg) + '</p>'
              : '') +
          cmBody +
          '</section>'
      );
    }
    // Replay
    if (d.replay && d.replay.labels.length > 1) {
      var rpLast = d.replay.labels.length - 1,
        rpK = ST.rpIdx != null && ST.rpGame === d.id && ST.rpIdx <= rpLast ? ST.rpIdx : rpLast,
        rf = rpFrame(d, rpK, dark, pal, me, ST.rpGame === d.id ? ST.rpSub : null);
      h.push(
        '<section class="card wide"><h2>Replay</h2><p class="sub">Watch the game unfold round by round, or one move at a time with the move buttons: tiles and tokens on the board, who runs where in operating rounds, standings, prices.</p>' +
          '<div class="gslide"><button id="rp-play" title="Play or pause">' +
          (ST.rpPlay ? '⏸' : '▶') +
          '</button><button id="rp-p" title="Previous">◀</button><input type="range" id="rp-i" min="0" max="' +
          rpLast +
          '" value="' +
          rpK +
          '"><button id="rp-n" title="Next">▶</button><button id="rp-mp" title="Back one move">◂ move</button><button id="rp-mn" title="Forward one move">move ▸</button>' +
          '<b id="rp-l">' +
          esc(d.replay.labels[rpK]) +
          '</b><select id="rp-sp" title="Speed"><option value="0.5">slow</option><option value="1" selected>normal</option><option value="2">fast</option></select></div>' +
          '<div id="rp-cap">' +
          capHtml(d, rpK) +
          '</div><div class="rpb"><div id="rp-map" class="rpm">' +
          rf.map +
          '</div><div id="rp-side" class="rps">' +
          rf.side +
          '</div></div></section>'
      );
    }
    // ---- 0.21 cards
    try {
      var c21 = function (c) {
        return '<i class="sw" style="background:' + displayColor(c || '#999', dark) + '"></i>';
      };
      var sg21 = function (v) {
        return v == null ? '—' : (v >= 0 ? '+' : '−') + esc(m(Math.abs(Math.round(v))));
      };
      var lab21 = function (lab) {
        return String(lab)
          .replace(/^Operating Round /, 'OR ')
          .replace(/^Stock Round /, 'SR ')
          .replace(/ \(of \d+\)$/, '');
      };
      var tk21 = {};
      (d.ticker || []).forEach(function (t9) {
        tk21[t9.name] = t9.color;
      });
      var pc21 = {};
      d.players.forEach(function (p) {
        pc21[p.name] = pal[p.idx % pal.length];
      });
      AN2 = d.analysis;
      // per-company profit and loss
      if (AN2 && d.routes && d.routes.length) {
        var plByCorp = {},
          plG = function (n) {
            return plByCorp[n] || (plByCorp[n] = { corp: n, rev: 0, kept: 0, trn: 0, tile: 0, tok: 0 });
          };
        d.routes.forEach(function (R) {
          R.corps.forEach(function (c) {
            if (c.trains.length && c.totalN != null && tk21[c.corp] !== undefined) {
              var o = plG(c.corp);
              o.rev += c.totalN;
              o.kept += /^withholds/.test(c.kind) ? c.totalN : /half/i.test(c.kind) ? c.totalN / 2 : 0;
            }
          });
        });
        (AN2.trains || []).forEach(function (t) {
          if (tk21[t.buyer] !== undefined) plG(t.buyer).trn += t.price;
        });
        (AN2.track || []).forEach(function (x) {
          var o = plG(x.corp);
          o.tile += x.tileCost;
          o.tok += x.tokenCost;
        });
        // loan interest (1817 family): "<company> pays $N interest for ..."
        var plInt = false;
        try {
          ((d.gameLog || {}).rounds || []).forEach(function (r) {
            r.lines.forEach(function (l) {
              var mi = /^(.+?) pays (.+?) interest for /.exec(l.msg || '');
              if (mi && tk21[mi[1]] !== undefined) {
                var o = plG(mi[1]);
                o.int = (o.int || 0) + Math.abs(numIn(mi[2]));
                plInt = true;
              }
            });
          });
        } catch (eI) {}
        Object.keys(plByCorp).forEach(function (k) {
          plByCorp[k].int = plByCorp[k].int || 0;
        });
        var plRows = Object.keys(plByCorp)
          .map(function (k) {
            return plByCorp[k];
          })
          .filter(function (o) {
            return o.rev || o.trn || o.tile || o.tok || o.int;
          })
          .sort(function (a, b) {
            return b.rev - a.rev;
          });
        var plChartOn = !!w.echarts && ST.plView !== 'table',
          plTake = '';
        try {
          var plTop = plRows[0],
            plSp = plRows.slice().sort(function (a, b) {
              return b.trn - a.trn;
            })[0];
          plTake =
            '<p class="take"><b>' +
            esc(plTop.corp) +
            '</b> earned the most (' +
            esc(m(plTop.rev)) +
            ')' +
            (plSp && plSp.trn
              ? ' · <b>' + esc(plSp.corp) + '</b> spent the most on trains (' + esc(m(plSp.trn)) + ')'
              : '') +
            '</p>';
        } catch (eL) {}
        if (plRows.length)
          h.push(
            '<section class="card wide"><h2>Company profit and loss</h2>' +
              (w.echarts
                ? '<p class="sub"><span class="pvt">' +
                  [
                    ['chart', 'Chart'],
                    ['table', 'Table']
                  ]
                    .map(function (x) {
                      return (
                        '<button class="lnk pv' +
                        ((x[0] === 'chart') === plChartOn ? ' on' : '') +
                        '" data-pv="pl:' +
                        x[0] +
                        '">' +
                        x[1] +
                        '</button>'
                      );
                    })
                    .join(' · ') +
                  '</span></p>'
                : '') +
              plTake +
              (plChartOn
                ? '<p class="sub">Spending on trains, tiles' +
                  (plInt ? ', tokens and loan interest' : ' and tokens') +
                  ' for each company over the whole game. ◆ marks its revenue.</p><div class="chart" id="c-pl"></div>'
                : '') +
              '<div class="plt"' +
              (plChartOn ? ' style="display:none"' : '') +
              '><p class="sub">For each company over the whole game: revenue from its runs, how much went to shareholders and how much it kept, and what it spent on trains, tiles and tokens' +
              (plInt ? ' and paid in loan interest' : '') +
              '. The last column is what the treasury kept after spending (negative means the spending came from elsewhere: share sales, loans or the president). Train purchases include trains bought from other companies.</p><div class="tw"><table><thead><tr><th>Company</th><th>Revenue</th><th>Paid out</th><th>Kept</th><th>Trains</th><th>Tiles</th><th>Tokens</th>' +
              (plInt ? '<th>Interest</th>' : '') +
              '<th>Kept after spending</th></tr></thead><tbody>' +
              plRows
                .map(function (o) {
                  var net = o.kept - o.trn - o.tile - o.tok - o.int;
                  return (
                    '<tr><td>' +
                    c21(tk21[o.corp]) +
                    '<b>' +
                    esc(o.corp) +
                    '</b></td><td>' +
                    esc(m(o.rev)) +
                    '</td><td>' +
                    esc(m(o.rev - o.kept)) +
                    '</td><td>' +
                    esc(m(o.kept)) +
                    '</td><td>' +
                    esc(m(o.trn)) +
                    '</td><td>' +
                    esc(m(o.tile)) +
                    '</td><td>' +
                    esc(m(o.tok)) +
                    '</td>' +
                    (plInt ? '<td>' + esc(m(o.int)) + '</td>' : '') +
                    '<td><span class="' +
                    (net >= 0 ? 'st-good' : 'st-warn') +
                    '">' +
                    sg21(net) +
                    '</span></td></tr>'
                  );
                })
                .join('') +
              '</tbody></table></div></div></section>'
          );
      }
      // cash flow per player
      if (AN2 && AN2.cash && AN2.cash.length) {
        var tot = {};
        d.players.forEach(function (p) {
          tot[p.name] = { inn: 0, out: 0 };
        });
        AN2.cash.forEach(function (c) {
          d.players.forEach(function (p) {
            var o = c.pp[p.name];
            if (o) {
              tot[p.name].inn += o.div + o.priv + o.sales;
              tot[p.name].out += o.buys;
            }
          });
        });
        var cashOn = !!w.echarts && ST.cashView !== 'table',
          cashTake = '';
        try {
          var cb = null;
          AN2.cash.forEach(function (c) {
            d.players.forEach(function (p) {
              var o = c.pp[p.name];
              if (!o) return;
              var net = o.div + o.priv + o.sales - o.buys;
              if (!cb || net > cb.net) cb = { net: net, who: p.name, at: c.label };
            });
          });
          if (cb && cb.net > 0)
            cashTake =
              '<p class="take">Biggest single round: <b>' +
              esc(cb.who) +
              '</b> ' +
              esc(sg21(cb.net)) +
              ' at ' +
              esc(cb.at) +
              '</p>';
        } catch (eC) {}
        h.push(
          '<section class="card wide"><h2>Cash flow per player</h2>' +
            (w.echarts
              ? '<p class="sub"><span class="pvt">' +
                [
                  ['chart', 'Heat grid'],
                  ['table', 'Table']
                ]
                  .map(function (x) {
                    return (
                      '<button class="lnk pv' +
                      ((x[0] === 'chart') === cashOn ? ' on' : '') +
                      '" data-pv="cash:' +
                      x[0] +
                      '">' +
                      x[1] +
                      '</button>'
                    );
                  })
                  .join(' · ') +
                '</span></p>'
              : '') +
            cashTake +
            (cashOn
              ? '<p class="sub"><span style="color:#2a78d6">■</span> money in &nbsp;<span style="color:#eb6834">■</span> money out. Net change per round; hover a cell for the breakdown.</p><div class="chart" id="c-cash"></div>'
              : '') +
            '<div class="plt"' +
            (cashOn ? ' style="display:none"' : '') +
            '><p class="sub">Money in (dividends, private companies, share sales) and money out (shares bought, auctions won) for each player in each round. The number shown is the net change from those; train funding and emergency buys are not in the log, so they are not included.</p><div class="tw" style="max-height:380px;overflow-y:auto"><table><thead><tr><th>Round</th>' +
            d.players
              .map(function (p) {
                return '<th>' + esc(p.name) + '</th>';
              })
              .join('') +
            '</tr></thead><tbody>' +
            '<tr style="font-weight:700"><td style="text-align:left">Total</td>' +
            d.players
              .map(function (p) {
                var o = tot[p.name];
                return (
                  '<td title="' + esc('in ' + m(o.inn) + ', out ' + m(o.out)) + '">' + sg21(o.inn - o.out) + '</td>'
                );
              })
              .join('') +
            '</tr>' +
            AN2.cash
              .slice()
              .reverse()
              .map(function (c) {
                return (
                  '<tr><td style="text-align:left">' +
                  esc(c.label) +
                  '</td>' +
                  d.players
                    .map(function (p) {
                      var o = c.pp[p.name];
                      if (!o) return '<td></td>';
                      var net = o.div + o.priv + o.sales - o.buys;
                      return (
                        '<td title="' +
                        esc(
                          'dividends ' +
                            m(o.div) +
                            ', privates ' +
                            m(o.priv) +
                            ', sales ' +
                            m(o.sales) +
                            ', bought ' +
                            m(o.buys)
                        ) +
                        '">' +
                        (net
                          ? '<span class="' + (net >= 0 ? 'st-good' : 'st-warn') + '">' + sg21(net) + '</span>'
                          : '<span style="color:var(--text-muted)">·</span>') +
                        '</td>'
                      );
                    })
                    .join('') +
                  '</tr>'
                );
              })
              .join('') +
            '</tbody></table></div></div></section>'
        );
      }
      // ownership over time
      if (AN2 && AN2.own && AN2.own.labels.length > 1) {
        var ocs = Object.keys(AN2.own.corps).filter(function (nm) {
          return d.players.some(function (p) {
            return AN2.own.corps[nm][p.name].some(function (v) {
              return v > 0;
            });
          });
        });
        if (ocs.length) {
          var oc = ocs.indexOf(ST.ownCorp) >= 0 ? ST.ownCorp : ocs[0],
            OW = AN2.own,
            nF = OW.labels.length,
            W = 640,
            H = 190,
            L0 = 40,
            R0 = 10,
            T0 = 8,
            B0 = 24,
            pw = W - L0 - R0,
            plotH = H - T0 - B0;
          var xs = function (i) {
              return L0 + (nF > 1 ? i / (nF - 1) : 0) * pw;
            },
            ys = function (v) {
              return T0 + plotH - (v / 100) * plotH;
            };
          var cum = new Array(nF).fill(0),
            polys = '';
          d.players.forEach(function (p) {
            var vals = OW.corps[oc][p.name],
              lo = cum.slice(),
              hi = cum.map(function (c, i) {
                return c + vals[i];
              });
            if (
              vals.some(function (v) {
                return v > 0;
              })
            ) {
              var top = hi.map(function (v, i) {
                  return xs(i).toFixed(1) + ',' + ys(v).toFixed(1);
                }),
                bot = lo
                  .map(function (v, i) {
                    return xs(i).toFixed(1) + ',' + ys(v).toFixed(1);
                  })
                  .reverse();
              polys +=
                '<polygon points="' +
                top.concat(bot).join(' ') +
                '" fill="' +
                pc21[p.name] +
                '" fill-opacity=".8" stroke="var(--surface-1)" stroke-width="1"><title>' +
                esc(p.name) +
                '</title></polygon>';
            }
            cum = hi;
          });
          var ax = '',
            xt = Math.max(1, Math.ceil(nF / 8));
          [0, 50, 100].forEach(function (v) {
            ax +=
              '<line x1="' +
              L0 +
              '" x2="' +
              (W - R0) +
              '" y1="' +
              ys(v).toFixed(1) +
              '" y2="' +
              ys(v).toFixed(1) +
              '" stroke="var(--grid)" stroke-width="1"/><text x="' +
              (L0 - 5) +
              '" y="' +
              (ys(v) + 3).toFixed(1) +
              '" text-anchor="end" font-size="10.5" fill="var(--text-muted)">' +
              v +
              '%</text>';
          });
          for (var oi = 0; oi < nF; oi += xt)
            ax +=
              '<text x="' +
              xs(oi).toFixed(1) +
              '" y="' +
              (H - 8) +
              '" text-anchor="middle" font-size="10.5" fill="var(--text-muted)">' +
              esc(OW.labels[oi]) +
              '</text>';
          h.push(
            '<section class="card wide"><h2>Ownership over time</h2><p class="sub">Who held how much of a company, round by round. The empty space above the colours is the part held by the bank (initial offering and market).</p>' +
              '<div class="tabs" id="own-tabs">' +
              ocs
                .map(function (nm) {
                  return (
                    '<button data-c="' +
                    esc(nm) +
                    '"' +
                    (nm === oc ? ' class="on"' : '') +
                    '>' +
                    c21(tk21[nm]) +
                    esc(nm) +
                    '</button>'
                  );
                })
                .join('') +
              '</div>' +
              '<div class="chart"><svg viewBox="0 0 ' +
              W +
              ' ' +
              H +
              '" role="img" aria-label="Ownership of ' +
              esc(oc) +
              ' over time" style="width:100%;max-width:720px">' +
              ax +
              polys +
              '</svg></div>' +
              '<div class="dq">' +
              d.players
                .map(function (p) {
                  return (
                    '<span class="chip"><i class="sw" style="background:' +
                    pc21[p.name] +
                    '"></i>' +
                    esc(p.name) +
                    '</span>'
                  );
                })
                .join('') +
              '</div></section>'
          );
        }
      }
      // president changes
      if (AN2 && AN2.presChanges && AN2.presChanges.length)
        h.push(
          '<section class="card wide"><h2>President changes</h2><p class="sub">Every time a company changed president, and when.</p><div class="tw"><table><thead><tr><th>When</th><th>Company</th><th>From</th><th>To</th></tr></thead><tbody>' +
            AN2.presChanges
              .slice()
              .reverse()
              .map(function (x) {
                return (
                  '<tr><td style="text-align:left">' +
                  esc(x.lab) +
                  '</td><td>' +
                  c21(tk21[x.corp]) +
                  '<b>' +
                  esc(x.corp) +
                  '</b></td><td>' +
                  esc(x.from) +
                  '</td><td><b>' +
                  esc(x.to) +
                  '</b></td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div></section>'
        );
      // who holds what
      if (AN2 && AN2.own && AN2.own.labels.length) {
        var lastI = AN2.own.labels.length - 1,
          hcs = Object.keys(AN2.own.corps).filter(function (nm) {
            return d.players.some(function (p) {
              return AN2.own.corps[nm][p.name][lastI] > 0;
            });
          });
        if (hcs.length && d.players.length) {
          var rowH = 39,
            nR = Math.max(hcs.length, d.players.length),
            HH = nR * rowH + 16,
            WW = 640,
            lx = 120,
            rx = WW - 120,
            ln = '',
            tx = '';
          var py = function (i) {
              return (
                14 + (i * (HH - 16)) / Math.max(d.players.length, 1) + (HH - 16) / Math.max(d.players.length, 1) / 2 - 7
              );
            },
            cy = function (i) {
              return 14 + (i * (HH - 16)) / hcs.length + (HH - 16) / hcs.length / 2 - 7;
            };
          d.players.forEach(function (p, pi) {
            hcs.forEach(function (nm, ci) {
              var v = AN2.own.corps[nm][p.name][lastI];
              if (v > 0)
                ln +=
                  '<line class="hl" data-p="' +
                  esc(p.name) +
                  '" data-c="' +
                  esc(nm) +
                  '" x1="' +
                  lx +
                  '" y1="' +
                  py(pi).toFixed(1) +
                  '" x2="' +
                  rx +
                  '" y2="' +
                  cy(ci).toFixed(1) +
                  '" stroke="' +
                  pc21[p.name] +
                  '" stroke-opacity=".6" stroke-width="' +
                  (0.8 + (v / 100) * 12).toFixed(1) +
                  '" stroke-linecap="round"><title>' +
                  esc(p.name + ' holds ' + v + '% of ' + nm) +
                  '</title></line>' +
                  '<text class="hv hvc" data-p="' +
                  esc(p.name) +
                  '" data-c="' +
                  esc(nm) +
                  '" x="' +
                  (rx - 6) +
                  '" y="' +
                  (cy(ci) - 5).toFixed(1) +
                  '" text-anchor="end" font-size="11.5" font-weight="700" fill="var(--text-primary)" style="display:none">' +
                  v +
                  '%</text><text class="hv hvp" data-p="' +
                  esc(p.name) +
                  '" data-c="' +
                  esc(nm) +
                  '" x="' +
                  (lx + 6) +
                  '" y="' +
                  (py(pi) - 5).toFixed(1) +
                  '" font-size="11.5" font-weight="700" fill="var(--text-primary)" style="display:none">' +
                  v +
                  '%</text>';
            });
            tx +=
              '<text class="hn" data-p="' +
              esc(p.name) +
              '" style="cursor:pointer" x="' +
              (lx - 8) +
              '" y="' +
              (py(pi) + 4).toFixed(1) +
              '" text-anchor="end" font-size="12" fill="var(--text-primary)">' +
              esc(p.name) +
              '</text>';
          });
          hcs.forEach(function (nm, ci) {
            tx +=
              '<g class="hn" data-c="' +
              esc(nm) +
              '" style="cursor:pointer"><circle cx="' +
              (rx + 10) +
              '" cy="' +
              cy(ci).toFixed(1) +
              '" r="5" fill="' +
              displayColor(tk21[nm] || '#999', dark) +
              '"/><text x="' +
              (rx + 20) +
              '" y="' +
              (cy(ci) + 4).toFixed(1) +
              '" font-size="12" fill="var(--text-primary)">' +
              esc(nm) +
              '</text></g>';
          });
          h.push(
            '<section class="card wide"><h2>Who holds what</h2><p class="sub">Each line joins a player to a company they hold shares in; the thicker the line, the bigger the stake. Hover (or tap) a player or a company to light up its connections and see the percentages.</p><div class="chart"><svg id="hw" viewBox="0 0 ' +
              WW +
              ' ' +
              HH +
              '" role="img" aria-label="Who holds which company" style="width:100%;max-width:720px">' +
              ln +
              tx +
              '</svg></div></section>'
          );
        }
      }
      // tile-lay history map
      if (AN2 && AN2.tilesLaid && d.hexMap && Object.keys(AN2.tilesLaid).length) {
        var tilesBy = AN2.tilesLaid,
          tint = {},
          tlc = {};
        Object.keys(tilesBy).forEach(function (hx) {
          var o = tilesBy[hx];
          tint[hx] = {
            c: displayColor(tk21[o.corp] || '#999', dark),
            t:
              hx +
              ': ' +
              o.n +
              (o.n === 1 ? ' tile laid' : ' tiles laid (' + (o.n - 1) + (o.n === 2 ? ' upgrade' : ' upgrades') + ')') +
              ', last by ' +
              o.corp +
              ' (#' +
              o.tile +
              ', ' +
              lab21(o.round) +
              ')'
          };
          tlc[o.corp] = (tlc[o.corp] || 0) + o.n;
        });
        h.push(
          '<section class="card wide"><h2>Tile-lay map</h2><p class="sub">Every hex a company has built on, coloured by the company that laid the latest tile there. Hover a hex for how many tiles went on it, who laid the last one and when.</p><div class="dq" style="margin-bottom:6px">' +
            Object.keys(tlc)
              .sort(function (a, b) {
                return tlc[b] - tlc[a];
              })
              .map(function (nm) {
                return '<span class="chip">' + c21(tk21[nm]) + esc(nm) + ' ' + tlc[nm] + '</span>';
              })
              .join('') +
            '</div>' +
            boardSvg(d, null, [], 760, null, tint) +
            '</section>'
        );
      }
      // market movement
      if (d.grid && d.gridHist && d.gridHist.length > 1) {
        var gh = d.gridHist,
          gA = gh[gh.length - 2],
          gB = gh[gh.length - 1],
          mv = [],
          cellP = function (pp) {
            var row = d.grid.cells[pp[0]],
              c = row && row[pp[1]];
            return c ? c.p : null;
          };
        Object.keys(gB.pos).forEach(function (nm) {
          var a = gA.pos[nm],
            b = gB.pos[nm];
          if (!a || !b) return;
          var pa = cellP(a),
            pb = cellP(b);
          if (pa == null || pb == null || (a[0] === b[0] && a[1] === b[1])) return;
          mv.push({ nm: nm, pa: pa, pb: pb, up: pb > pa || (pb === pa && (b[0] < a[0] || b[1] > a[1])) });
        });
        if (mv.length)
          h.push(
            '<section class="card wide"><h2>Market movement</h2><p class="sub">How share prices moved between ' +
              esc(gA.label) +
              ' and ' +
              esc(gB.label) +
              '. Use the Stock market round slider to see the squares themselves.</p><div class="dq">' +
              mv
                .sort(function (a, b) {
                  return Math.abs(b.pb - b.pa) - Math.abs(a.pb - a.pa);
                })
                .map(function (x) {
                  return (
                    '<span class="chip" data-corp="' +
                    esc(x.nm) +
                    '">' +
                    c21(tk21[x.nm]) +
                    '<b>' +
                    esc(x.nm) +
                    '</b> ' +
                    esc(m(x.pa)) +
                    ' <span class="' +
                    (x.up ? 'st-good' : 'st-warn') +
                    '">' +
                    (x.up ? '▲' : '▼') +
                    '</span> ' +
                    esc(m(x.pb)) +
                    '</span>'
                  );
                })
                .join('') +
              '</div></section>'
          );
      }
      // rust and obsolescence radar
      if (d.trainGroups && d.trainGroups.length) {
        var rr = d.trainGroups.filter(function (g) {
          return g.owned && (g.rustsOn || g.obsoleteOn);
        });
        if (rr.length) {
          var lastRun = {};
          (d.routes || []).forEach(function (R) {
            R.corps.forEach(function (c) {
              if (c.trains.length) lastRun[c.corp] = c;
            });
          });
          var nn = numIn;
          var ownTr = {};
          d.corps.forEach(function (c) {
            ownTr[c.name] = c.trains.length;
          });
          var rrows = rr
            .slice()
            .sort(function (a, b) {
              return (a.rustIn > 0 ? a.rustIn : 99) - (b.rustIn > 0 ? b.rustIn : 99);
            })
            .map(function (g) {
              var owners = Object.keys(g.owners || {}),
                eff = owners.map(function (o) {
                  var c = lastRun[o],
                    lost = 0;
                  if (c)
                    c.trains.forEach(function (t) {
                      if ((g.names || []).indexOf(t.train) >= 0) lost += nn(t.rev);
                    });
                  var left = (ownTr[o] || 0) - g.owners[o];
                  return (
                    c21(tk21[o]) +
                    esc(o) +
                    ' ' +
                    g.owners[o] +
                    (left <= 0 ? ' <span class="st-crit">no trains left</span>' : '') +
                    (lost
                      ? ' <small style="color:var(--text-muted)">(about ' + esc(m(lost)) + ' of its last run)</small>'
                      : '')
                  );
                });
              return (
                '<tr><td><b>' +
                esc(g.sym) +
                '</b></td><td>' +
                (g.rustsOn
                  ? 'rusts when ' +
                    esc(g.rustsOn) +
                    ' is bought' +
                    (g.rustIn > 0 ? ' <small class="st-crit">' + buysTxt(g.rustIn) + '</small>' : '')
                  : '') +
                (g.obsoleteOn
                  ? (g.rustsOn ? '<br>' : '') +
                    'obsolete when ' +
                    esc(g.obsoleteOn) +
                    ' is bought' +
                    (g.obsIn > 0 ? ' <small class="st-warn">' + buysTxt(g.obsIn) + '</small>' : '')
                  : '') +
                '</td><td style="text-align:left;white-space:normal">' +
                eff.join('<br>') +
                '</td></tr>'
              );
            });
          h.push(
            '<section class="card wide"><h2>Rust and obsolescence radar</h2><p class="sub">The trains running now that will rust or go obsolete, when that happens, and which companies are hit. The revenue shown is what those trains earned in the company’s latest logged run, as a hint of what will be lost.</p><div class="tw"><table><thead><tr><th>Train</th><th>What happens</th><th>Who loses them</th></tr></thead><tbody>' +
              rrows.join('') +
              '</tbody></table></div></section>'
          );
        }
      }
      // priority deal tracker
      if (AN2 && AN2.prio && AN2.prio.length) {
        var pcnt = {};
        AN2.prio.forEach(function (x) {
          pcnt[x.who] = (pcnt[x.who] || 0) + 1;
        });
        h.push(
          '<section class="card wide"><h2>Priority deal tracker</h2><p class="sub">Who had priority deal at the start of each stock round, and the first thing they did with it.</p><div class="dq" style="margin-bottom:6px">' +
            d.players
              .map(function (p) {
                return (
                  '<span class="chip"><i class="sw" style="background:' +
                  pc21[p.name] +
                  '"></i>' +
                  esc(p.name) +
                  ' ' +
                  (pcnt[p.name] || 0) +
                  '×</span>'
                );
              })
              .join('') +
            '</div><div class="tw" style="max-height:300px;overflow-y:auto"><table><thead><tr><th>Round</th><th>Priority</th><th>First action</th></tr></thead><tbody>' +
            AN2.prio
              .slice()
              .reverse()
              .map(function (x) {
                return (
                  '<tr' +
                  (me && x.who === me ? ' class="merow"' : '') +
                  '><td style="text-align:left">' +
                  esc(x.lab) +
                  '</td><td><b>' +
                  esc(x.who) +
                  '</b></td><td style="text-align:left;white-space:normal">' +
                  esc((x.first || '').replace(/^.+? (?=(buys|pars|sells|passes|bids|wins))/, '')) +
                  '</td></tr>'
                );
              })
              .join('') +
            '</tbody></table></div></section>'
        );
      }
      // game-end clock
      if (d.live && d.live.end && !d.finished) {
        var en2 = d.live.end,
          parts = [];
        if (en2.triggered)
          parts.push(
            '<div class="v st-crit">Triggered</div><div class="d2">' +
              esc(en2.triggered.reason) +
              ' → ends ' +
              esc(en2.triggered.timing) +
              '</div>'
          );
        else {
          if (en2.bankORs != null)
            parts.push(
              '<div class="v">≈ ' +
                (en2.bankORs < 10 ? en2.bankORs.toFixed(1) : Math.round(en2.bankORs)) +
                ' <small class="sm">ORs until the bank runs dry at this pace</small></div>'
            );
          en2.conditions.forEach(function (c) {
            if (c.via)
              parts.push(
                '<div class="d2">• ' +
                  esc(c.text || c.reason) +
                  ': trigger train <b>' +
                  esc(c.via.train) +
                  '</b> is ' +
                  (c.via.away === 1 ? 'the next one bought' : c.via.away + ' trains away') +
                  '</div>'
              );
          });
        }
        if (parts.length)
          h.push(
            '<section class="card wide"><h2>Game-end clock</h2><p class="sub">How close the game is to ending, by every route the rules allow</p>' +
              parts.join('') +
              '</section>'
          );
      }
    } catch (e21) {
      h.push(
        '<section class="card wide"><h2>More analysis</h2><p class="sub">Some of the new cards could not be built for this game (' +
          esc(String((e21 && e21.message) || e21)) +
          ').</p></section>'
      );
    }
    // ---- 0.22: friends over time, head-to-head, pace benchmark (from the players' public profile pages)
    var fhModel = null,
      fhChart = null;
    try {
      var FH = ST.fh && ST.fh.gid === d.id ? ST.fh : null,
        uids = d.players
          .map(function (p) {
            return p.uid;
          })
          .filter(Boolean);
      var fhBody = '';
      if (FH && FH.games) {
        var fN = function (v) {
            return v == null ? '—' : Math.round(v).toLocaleString('en-US');
          },
          byUid = {};
        d.players.forEach(function (p) {
          if (p.uid) byUid[p.uid] = p;
        });
        var titleSel = ST.fhTitle === 'all' ? 'all' : 'this',
          pool = FH.games.filter(function (g) {
            return titleSel === 'all' || g.title === d.title;
          });
        var has = function (g, u) {
          return (
            g.players.some(function (p) {
              return p.id === u;
            }) && g.result[u] != null
          );
        };
        var same = pool
          .filter(function (g) {
            return uids.every(function (u) {
              return has(g, u);
            });
          })
          .sort(function (a, b) {
            return a.at - b.at;
          });
        var dt = function (g) {
          return g.at ? new Date(g.at * 1000).toISOString().slice(0, 10) : '';
        };
        // head-to-head over every game both played
        var h2h = {};
        uids.forEach(function (a) {
          uids.forEach(function (b) {
            if (a !== b) h2h[a + '|' + b] = { w: 0, l: 0, t: 0, diff: 0 };
          });
        });
        pool.forEach(function (g) {
          uids.forEach(function (a) {
            uids.forEach(function (b) {
              if (a === b || !has(g, a) || !has(g, b)) return;
              var o = h2h[a + '|' + b],
                x = g.result[a],
                y = g.result[b];
              if (x > y) o.w++;
              else if (x < y) o.l++;
              else o.t++;
              o.diff += x - y;
            });
          });
        });
        var pcol = function (u) {
          return pal[byUid[u].idx % pal.length];
        };
        fhBody +=
          '<div class="tabs"><button class="pill fht' +
          (titleSel === 'this' ? ' cur' : '') +
          '" data-t="this">' +
          esc(d.title) +
          ' only</button><button class="pill fht' +
          (titleSel === 'all' ? ' cur' : '') +
          '" data-t="all">All titles</button></div>';
        fhBody +=
          '<h3 style="font-size:12px;margin:10px 0 4px">Head-to-head</h3><p class="sub">Every game two players both finished: wins–losses of the player in the row against the player in the column (hover for the average score difference).</p><div class="tw"><table><thead><tr><th></th>' +
          uids
            .map(function (u) {
              return '<th>' + esc(byUid[u].name) + '</th>';
            })
            .join('') +
          '</tr></thead><tbody>' +
          uids
            .map(function (a) {
              return (
                '<tr' +
                (me && byUid[a].name === me ? ' class="merow"' : '') +
                '><td><b>' +
                esc(byUid[a].name) +
                '</b></td>' +
                uids
                  .map(function (b) {
                    if (a === b) return '<td style="color:var(--text-muted)">·</td>';
                    var o = h2h[a + '|' + b],
                      n = o.w + o.l + o.t;
                    return (
                      '<td title="' +
                      esc(n ? 'average difference ' + fN(o.diff / n) + ' over ' + n + ' games' : 'no games together') +
                      '">' +
                      (n
                        ? '<span class="' +
                          (o.w > o.l ? 'st-good' : o.w < o.l ? 'st-warn' : '') +
                          '">' +
                          o.w +
                          '–' +
                          o.l +
                          '</span>' +
                          (o.t ? ' <small style="color:var(--text-muted)">' + o.t + ' tied</small>' : '')
                        : '<span style="color:var(--text-muted)">—</span>') +
                      '</td>'
                    );
                  })
                  .join('') +
                '</tr>'
              );
            })
            .join('') +
          '</tbody></table></div>';
        if (same.length) {
          fhBody +=
            '<h3 style="font-size:12px;margin:12px 0 4px">The same ' +
            uids.length +
            ' players, game by game (' +
            same.length +
            ' game' +
            (same.length === 1 ? '' : 's') +
            ')</h3><div class="tw" style="max-height:340px;overflow-y:auto"><table><thead><tr><th>Date</th><th>Game</th>' +
            (titleSel === 'all' ? '<th>Title</th>' : '') +
            uids
              .map(function (u) {
                return '<th>' + esc(byUid[u].name) + '</th>';
              })
              .join('') +
            '</tr></thead><tbody>' +
            same
              .slice()
              .reverse()
              .map(function (g) {
                var best = Math.max.apply(
                  null,
                  uids.map(function (u) {
                    return g.result[u];
                  })
                );
                return (
                  '<tr><td style="text-align:left">' +
                  esc(dt(g)) +
                  '</td><td><a href="/game/' +
                  g.id +
                  '" target="_blank" rel="noopener">#' +
                  g.id +
                  '</a></td>' +
                  (titleSel === 'all' ? '<td>' + esc(g.title) + '</td>' : '') +
                  uids
                    .map(function (u) {
                      var v = g.result[u];
                      return '<td>' + (v === best ? '<b class="st-good">' + fN(v) + '</b>' : fN(v)) + '</td>';
                    })
                    .join('') +
                  '</tr>'
                );
              })
              .join('') +
            '</tbody></table></div>';
          var wins = {};
          uids.forEach(function (u) {
            wins[u] = 0;
          });
          same.forEach(function (g) {
            var best = Math.max.apply(
              null,
              uids.map(function (u) {
                return g.result[u];
              })
            );
            uids.forEach(function (u) {
              if (g.result[u] === best) wins[u]++;
            });
          });
          fhBody +=
            '<div class="dq" style="margin-top:6px">' +
            uids
              .map(function (u) {
                return (
                  '<span class="chip"><i class="sw" style="background:' +
                  pcol(u) +
                  '"></i>' +
                  esc(byUid[u].name) +
                  ' won ' +
                  wins[u] +
                  '</span>'
                );
              })
              .join('') +
            '</div>';
          if (same.length >= 2 && titleSel === 'this') {
            fhModel = {
              labels: same.map(function (g) {
                return dt(g).slice(2);
              }),
              fmt: fN,
              series: uids.map(function (u) {
                return {
                  name: byUid[u].name,
                  color: pcol(u),
                  values: same.map(function (g) {
                    return g.result[u];
                  })
                };
              })
            };
            fhChart = lineChart(fhModel, { title: 'Final score per game', dark: dark });
            fhBody +=
              '<h3 style="font-size:12px;margin:12px 0 4px">Progress over time</h3>' +
              legend(fhModel.series, dark) +
              '<div class="chart" id="c-fh">' +
              fhChart.svg +
              '<div class="tip"></div></div>';
          }
          // pace benchmark: where this live game is heading against what each player usually ends on
          var AR = d.analysis && d.analysis.range;
          if (!d.finished && AR && titleSel === 'this') {
            var othr = same.filter(function (g) {
              return g.id !== d.id;
            });
            if (othr.length)
              fhBody +=
                '<h3 style="font-size:12px;margin:12px 0 4px">Pace benchmark</h3><p class="sub">Where each player is heading in this game at the current pace, against their average final score in the ' +
                othr.length +
                ' earlier game' +
                (othr.length === 1 ? '' : 's') +
                ' with the same group.</p><div class="tw"><table><thead><tr><th>Player</th><th>Usual final</th><th>Heading for</th><th>Difference</th></tr></thead><tbody>' +
                AR.rows
                  .map(function (r) {
                    var u = null;
                    d.players.forEach(function (p) {
                      if (p.name === r.name) u = p.uid;
                    });
                    if (!u) return '';
                    var av =
                        othr.reduce(function (a, g) {
                          return a + g.result[u];
                        }, 0) / othr.length,
                      df = r.mid - av;
                    return (
                      '<tr' +
                      (me && r.name === me ? ' class="merow"' : '') +
                      '><td><b>' +
                      esc(r.name) +
                      '</b></td><td>' +
                      fN(av) +
                      '</td><td>' +
                      fN(r.mid) +
                      '</td><td><span class="' +
                      (df >= 0 ? 'st-good' : 'st-warn') +
                      '">' +
                      (df >= 0 ? '+' : '−') +
                      fN(Math.abs(df)) +
                      '</span></td></tr>'
                    );
                  })
                  .join('') +
                '</tbody></table></div>';
          }
        } else
          fhBody +=
            '<p class="sub" style="margin-top:8px">No finished games found with exactly these players' +
            (titleSel === 'this' ? ' in ' + esc(d.title) + ' (try All titles)' : '') +
            '.</p>';
      }
      if (uids.length > 1)
        h.push(
          '<section class="card wide"><h2>Friends over time</h2><p class="sub">Loads the public profile pages of the players in this game, for head-to-head records, your progress game after game, and a pace benchmark for a running game. Scores only, nothing is replayed.</p>' +
            (privacyOn()
              ? '<p class="sub" style="margin:0">Not available in privacy mode: the profile pages show real names. Switch privacy off in the ⋯ menu to use it.</p></section>'
              : '<div class="tb"><button id="fh-go" class="ib">' +
                (FH && FH.games ? 'Reload' : 'Load history') +
                '</button></div>' +
                (FH && FH.msg ? '<p class="sub" style="margin:8px 0 0">' + esc(FH.msg) + '</p>' : '') +
                fhBody +
                '</section>')
        );
    } catch (eFh) {
      h.push(
        '<section class="card wide"><h2>Friends over time</h2><p class="sub">Could not be built (' +
          esc(String((eFh && eFh.message) || eFh)) +
          ').</p></section>'
      );
    }
    // Game info
    if (d.info) {
      var I = d.info,
        row = function (k, v) {
          return v
            ? '<tr><td style="color:var(--text-secondary)">' +
                esc(k) +
                '</td><td style="text-align:left;white-space:normal">' +
                v +
                '</td></tr>'
            : '';
        };
      h.push(
        '<section class="card wide"><h2>Game info</h2><p class="sub">How this game is set up</p><div class="tw"><table><tbody>' +
          row('Title', esc(d.title)) +
          row('Players', String(I.players)) +
          row(
            'Development stage',
            I.stage
              ? esc(I.stage) +
                  (/alpha|beta/i.test(I.stage)
                    ? ' <small class="st-warn">still in development on 18xx.games, rules may change</small>'
                    : '')
              : ''
          ) +
          (function () {
            var cur = (d.phases || []).filter(function (p) {
              return p.status === 'current';
            })[0];
            if (!cur) return '';
            var nx = (d.phases || []).filter(function (p) {
                return p.status === 'future';
              })[0],
              onT = Array.isArray(cur.on) ? cur.on.join(', ') : String(cur.on == null ? '' : cur.on);
            return row(
              'Rules now (phase ' + cur.name + ')',
              'Train limit ' +
                esc(cur.trainLimit) +
                (onT ? '<br>Tiles allowed: ' + esc(onT) : '') +
                (cur.ors
                  ? '<br>' + esc(cur.ors) + ' operating round' + (+cur.ors === 1 ? '' : 's') + ' per stock round'
                  : '') +
                (nx
                  ? '<br>Next phase ' +
                    esc(nx.name) +
                    (nx.inPurchases > 0
                      ? ' ' +
                        (nx.inPurchases === 1 ? 'on the next train bought' : 'in ' + nx.inPurchases + ' train buys')
                      : '')
                  : '')
            );
          })() +
          row('Optional rules', I.rules.length ? esc(I.rules.join(', ')) : 'none') +
          row('Play style', I.async ? 'asynchronous (correspondence)' : 'live') +
          row('Auto routing', esc(I.auto)) +
          row('Pinned version', esc(I.pin)) +
          row('The game ends when', I.ends && I.ends.length ? I.ends.map(esc).join('<br>') : '') +
          '</tbody></table></div></section>'
      );
    }
    h.push(pacingCard(d, pal, me));
    ST.tm = learnLevel() ? teachMoments(d) : [];
    h.push(teachCard(d, ST.tm));
    h.push(reportCard(d, me));
    h.push(stationsCard(d));
    try {
      h.push(
        timelineCard(d, dark, pal),
        heatCard(d, dark, m),
        flightCard(d, dark, m),
        bumpCard(d),
        trainFlowCard(d),
        moneyFlowCard(d)
      );
    } catch (eD1) {
      console.warn('18xx-JNNstats: new charts', eD1);
    }
    try {
      h.push(
        raceCard(d),
        posterCard(d),
        graveyardCard(d),
        moneyMapCard(d),
        reportCardsCard(d),
        gaugeCard(d),
        streamCard(d)
      );
    } catch (eD2) {
      console.warn('18xx-JNNstats: new charts', eD2);
    }
    try {
      ST.crModel = null;
      careerSave(d);
      h.push(decisionCard(d, pal), styleCard(d), careerCard(d, pal, me));
    } catch (eE) {
      console.warn('18xx-JNNstats: career', eE);
    }
    try {
      ST.wiModel = null;
      h.push(whatIfCard(d, me), sandboxCard(d, me));
    } catch (eF) {
      console.warn('18xx-JNNstats: what-if', eF);
    }
    h.push('</main>');

    var scrollY = w.scrollY || 0;
    ecDisposeAll(w);
    doc.body.innerHTML = h.join('');
    ST.roundKind = d.finished || !d.live ? null : d.live.isOR ? 'or' : d.live.isSR ? 'sr' : 'other';
    applyLayout(w, d.finished ? 'review' : 'live');
    try {
      decorateNames(doc, d, pal, dark);
    } catch (eDn) {}
    w.scrollTo(0, scrollY);
    attachHover(doc, doc.getElementById('c-value'), vModel, vChart, function (i) {
      var vals = vModel.series
        .map(function (s) {
          return s.values[i];
        })
        .filter(function (v) {
          return v != null;
        });
      return vals.length > 1
        ? '<div class="r" style="margin-top:3px;color:var(--text-muted)"><span>spread</span><span>' +
            esc(m(Math.max.apply(null, vals) - Math.min.apply(null, vals))) +
            '</span></div>'
        : '';
    });
    attachHover(doc, doc.getElementById('c-rev'), rModel, rChart);
    attachHover(doc, doc.getElementById('c-price'), pModel, pChart);
    if (dlChart) attachHover(doc, doc.getElementById('c-debt'), dlModel, dlChart);
    var hwS = doc.getElementById('hw');
    if (hwS) {
      var hwSel = null,
        hwApply = function (k, v) {
          var all = hwS.querySelectorAll('.hl,.hn,.hv');
          Array.prototype.forEach.call(all, function (e) {
            e.style.opacity = '';
            if (e.classList.contains('hv')) e.style.display = 'none';
          });
          if (!k) return;
          var ps = {},
            cs = {};
          Array.prototype.forEach.call(hwS.querySelectorAll('.hl'), function (l) {
            if (l.getAttribute('data-' + k) === v) {
              ps[l.getAttribute('data-p')] = 1;
              cs[l.getAttribute('data-c')] = 1;
            } else l.style.opacity = '.07';
          });
          Array.prototype.forEach.call(hwS.querySelectorAll('.hn'), function (n) {
            var pp = n.getAttribute('data-p'),
              cc = n.getAttribute('data-c');
            if (
              !(
                (pp && ((pp === v && k === 'p') || (ps[pp] && k === 'c'))) ||
                (cc && ((cc === v && k === 'c') || (cs[cc] && k === 'p')))
              )
            )
              n.style.opacity = '.25';
          });
          Array.prototype.forEach.call(hwS.querySelectorAll('.hv'), function (x) {
            if (x.getAttribute('data-' + k) === v && x.classList.contains(k === 'p' ? 'hvc' : 'hvp'))
              x.style.display = '';
          });
        };
      Array.prototype.forEach.call(hwS.querySelectorAll('.hn'), function (n) {
        var k = n.getAttribute('data-p') ? 'p' : 'c',
          v = n.getAttribute('data-' + k);
        n.onmouseenter = function () {
          if (!hwSel) hwApply(k, v);
        };
        n.onmouseleave = function () {
          if (!hwSel) hwApply();
        };
        n.onclick = function () {
          if (hwSel === k + v) {
            hwSel = null;
            hwApply();
          } else {
            hwSel = k + v;
            hwApply(k, v);
          }
        };
      });
    }
    // ECharts layer: replaces the three SVG line charts when the library is available (pinned + integrity-checked); the SVG versions stay as the fallback
    if (w.echarts) {
      try {
        var phs = (d.events || [])
          .filter(function (e) {
            return e.kind === 'phase';
          })
          .map(function (e) {
            return { label: e.label, name: e.text.replace(/ begins$/, '') };
          });
        var ecOpt = { dark: dark, log: ST.chartMode === 'log', phases: phs };
        var ev = doc.getElementById('c-value'),
          er = doc.getElementById('c-rev'),
          ep = doc.getElementById('c-price');
        if (ev) {
          ecLine(w, ev, vModel, {
            dark: dark,
            log: ecOpt.log,
            phases: phs,
            events: d.events,
            marks: lm,
            height: 320,
            extra: function (i) {
              var vs = vModel.series
                .map(function (s) {
                  return s.values[i];
                })
                .filter(function (v) {
                  return v != null;
                });
              return vs.length > 1
                ? '<div style="margin-top:3px;color:#898781">spread ' +
                    esc(m(Math.max.apply(null, vs) - Math.min.apply(null, vs))) +
                    '</div>'
                : '';
            }
          });
          var lg = ev.parentNode.querySelector('.legend');
          if (lg) lg.style.display = 'none';
        }
        if (er) {
          ecLine(w, er, rModel, { dark: dark, phases: phs, events: d.events, height: 300 });
          var lg2 = er.parentNode.querySelector('.legend');
          if (lg2) lg2.style.display = 'none';
        }
        if (ep) {
          ecLine(w, ep, pModel, { dark: dark, log: ecOpt.log, phases: phs, events: d.events, height: 300 });
          var lg3 = ep.parentNode.querySelector('.legend');
          if (lg3) lg3.style.display = 'none';
        }
        var epl = doc.getElementById('c-pl');
        if (epl && typeof plRows !== 'undefined')
          ecPL(w, epl, plRows, {
            dark: dark,
            m: m,
            cols: (function () {
              var cc = {};
              plRows.forEach(function (r) {
                cc[r.corp] = displayColor(tk21[r.corp] || '#999', dark);
              });
              return cc;
            })()
          });
        var ebp = doc.getElementById('c-bump');
        if (ebp) ecBump(w, ebp, d, pal, dark, m);
        var etf = doc.getElementById('c-tflow'),
          cc0 = corpCol(d);
        if (etf) {
          var tfm = trainFlowModel(d);
          ecSankey(
            w,
            etf,
            tfm.links,
            function (n) {
              return cc0[n]
                ? displayColor(cc0[n], dark)
                : /^Still/.test(n)
                  ? '#2e9e5b'
                  : n === 'Gone'
                    ? '#9a9a9a'
                    : trainColor(d, n.replace(/ train$/, ''));
            },
            dark,
            null,
            null,
            tfm.nodes
          );
        }
        var emf = doc.getElementById('c-mflow');
        if (emf) {
          var mfm = moneyFlowModel(d),
            pc0 = {};
          d.players.forEach(function (p) {
            pc0[p.name] = pal[p.idx % pal.length];
          });
          ecSankey(
            w,
            emf,
            mfm.links,
            function (n) {
              var cn = n.replace(/ dividends$/, '');
              return (
                pc0[n] ||
                (cc0[cn]
                  ? displayColor(cc0[cn], dark)
                  : n === 'Share sales and shorts'
                    ? '#9a9a9a'
                    : n === 'Dividends paid on shorts'
                      ? '#d9534f'
                      : '#c9a227')
              );
            },
            dark,
            m
          );
        }
        var ewi = doc.getElementById('c-whatif');
        if (ewi && ST.wiModel) ecWhatIf(w, ewi, d, pal, dark, m);
        var esy = doc.getElementById('c-style');
        if (esy) ecStyle(w, esy, d, pal, dark, styleVectors(d));
        if (ST.crModel) {
          var ecd = doc.getElementById('c-crdec'),
            CRM = ST.crModel,
            C2 = ecInk(dark);
          if (ecd) {
            var chd = ecInit(w, ecd, 200);
            chd.setOption({
              animationDuration: 400,
              textStyle: { fontFamily: 'inherit' },
              grid: { left: 36, right: 14, top: 14, bottom: 26 },
              tooltip: {
                trigger: 'axis',
                backgroundColor: C2.surf,
                borderColor: C2.grid,
                textStyle: { color: C2.ink, fontSize: 12 },
                formatter: function (ps) {
                  var x = CRM.dec[ps[0].dataIndex];
                  return esc(x.t) + ': decision score <b>' + x.v + '</b>, place ' + x.p + ' of ' + x.n;
                }
              },
              xAxis: {
                type: 'category',
                data: CRM.dec.map(function (x, i) {
                  return i + 1 + '. ' + x.t;
                }),
                axisLabel: { color: C2.mut },
                axisLine: { lineStyle: { color: C2.grid } }
              },
              yAxis: {
                type: 'value',
                min: 0,
                max: 100,
                axisLabel: { color: C2.mut },
                splitLine: { lineStyle: { color: C2.grid } }
              },
              series: [
                {
                  type: 'line',
                  data: CRM.dec.map(function (x) {
                    return x.v;
                  }),
                  smooth: 0.3,
                  symbolSize: 7,
                  lineStyle: { width: 3, color: '#3987e5' },
                  itemStyle: { color: '#3987e5' },
                  areaStyle: { color: 'rgba(57,135,229,.12)' }
                }
              ]
            });
          }
          var ecy = doc.getElementById('c-crsty');
          if (ecy) ecStyle(w, ecy, d, pal, dark, [{ name: CRM.name + ' (usual)', v: CRM.sty, color: '#3987e5' }]);
        }
        var est = doc.getElementById('c-stream');
        if (est) ecStream(w, est, d, pal, dark, m);
        var ecs = doc.getElementById('c-cash');
        if (ecs && d.analysis && d.analysis.cash) ecHeat(w, ecs, d.analysis.cash, d.players, { dark: dark, m: m });
      } catch (eEc) {
        console.warn('18xx-JNNstats: chart library failed, using plain charts', eEc);
      }
    } else if (!w.__ecFail) {
      ensureEcharts(w).then(
        function () {
          if (ST.win === w && !w.closed) rerender();
        },
        function () {
          w.__ecFail = true;
        }
      );
    }
    // flash numbers that changed since the last update
    var vals = {};
    Array.prototype.forEach.call(doc.querySelectorAll('[data-f]'), function (el) {
      var k = el.getAttribute('data-f'),
        v = el.textContent;
      vals[k] = v;
      if (ST.prevGame === d.id && ST.prevVals && ST.prevVals[k] !== undefined && ST.prevVals[k] !== v)
        el.classList.add('fl');
    });
    ST.prevVals = vals;
    ST.prevGame = d.id;
    // glow around the window on your turn
    doc.documentElement.className = myTurn ? 'myturn' : '';
    // hover a company anywhere to light it up everywhere
    var hlSet = function (cn) {
      Array.prototype.forEach.call(doc.querySelectorAll('[data-corp]'), function (e) {
        e.classList.toggle('hl', cn != null && e.getAttribute('data-corp') === cn);
      });
    };
    doc.body.onmouseover = function (ev) {
      var tg = ev.target.closest ? ev.target.closest('[data-corp]') : null,
        cn = tg ? tg.getAttribute('data-corp') : null;
      if (cn !== ST.hlCorp) {
        ST.hlCorp = cn;
        hlSet(cn);
      }
    };
    if (ST.hlCorp) hlSet(ST.hlCorp);
    // stock market round slider (only the grid is redrawn so dragging stays smooth)
    var gr = doc.getElementById('gr-i');
    if (gr)
      gr.oninput = function () {
        var iv = +gr.value,
          gl = d.gridHist.length - 1;
        ST.gridIdx = iv >= gl ? null : iv;
        doc.getElementById('gr-l').textContent = iv >= gl ? 'Now' : d.gridHist[iv].label;
        doc.getElementById('gr-b').innerHTML = gridBody(d, dark, me, iv, m);
        if (ST.hlCorp) hlSet(ST.hlCorp);
      };
    var wiw = doc.getElementById('wi-who');
    if (wiw)
      wiw.onchange = function () {
        ST.wiWho = wiw.value;
        rerender();
      };
    var sbw = doc.getElementById('sb-who');
    if (sbw)
      sbw.onchange = function () {
        ST.sbWho = sbw.value;
        ST.sbSel = null;
        ST.sbRes = null;
        rerender();
      };
    var sbs = doc.getElementById('sb-sel');
    if (sbs)
      sbs.onchange = function () {
        ST.sbSel = +sbs.value;
        ST.sbRes = null;
        rerender();
      };
    var sbr = doc.getElementById('sb-run');
    if (sbr)
      sbr.onclick = function () {
        var raw = ST.game.raw,
          eff = effectiveActions(raw),
          cur = (ST.sbD || []).filter(function (x) {
            return x.i === +(sbs && sbs.value);
          })[0];
        if (!cur) return;
        var pick = (doc.querySelector('input[name="sbc"]:checked') || {}).value || 'drop',
          change = {},
          label;
        ST.sbPick = pick;
        if (pick === 'drop') {
          change.drop = true;
          label = 'not making the move “' + cur.text + '” (' + cur.round + ')';
        } else {
          var na = JSON.parse(JSON.stringify(cur.a));
          na.kind = pick.split(':')[1];
          change.action = na;
          label =
            cur.a.entity + ' choosing “' + pick.split(':')[1] + '” instead of “' + cur.a.kind + '” (' + cur.round + ')';
        }
        ST.sbSel = cur.i;
        ST.sbRes = { gid: d.id, busy: true };
        rerender();
        sbRun(raw, eff, cur.i, change).then(function (r) {
          r.gid = d.id;
          r.label = label;
          ST.sbRes = r;
          rerender();
        });
      };
    var crw = doc.getElementById('cr-who');
    if (crw)
      crw.onchange = function () {
        ST.crWho = crw.value;
        rerender();
      };
    var crg = doc.getElementById('cr-go');
    if (crg)
      crg.onclick = function () {
        var P = d.players.filter(function (p) {
          return (
            p.name ===
            (ST.crWho &&
            d.players.some(function (q) {
              return q.name === ST.crWho;
            })
              ? ST.crWho
              : me || d.players[0].name)
          );
        })[0];
        ST.career = { uid: P.uid, msg: 'Loading the profile…' };
        rerender();
        loadProfile(P.uid).then(
          function (gs) {
            ST.career = { uid: P.uid, games: gs };
            rerender();
          },
          function (e) {
            ST.career = { uid: P.uid, msg: 'Could not read the profile page (' + ((e && e.message) || e) + ').' };
            rerender();
          }
        );
      };
    Array.prototype.forEach.call(doc.querySelectorAll('.stb'), function (b) {
      b.onclick = function () {
        ST.streamBy = b.getAttribute('data-b');
        rerender();
      };
    });
    if (ST.raceRaf) {
      w.clearTimeout(ST.raceRaf);
      ST.raceRaf = null;
    }
    var rcv = doc.getElementById('race-cv');
    if (rcv) {
      var rn = d.valueHistory.labels.length,
        rW = Math.max(480, Math.min(900, rcv.clientWidth || 700));
      rcv.width = rW * 2;
      rcv.height = (d.players.length * 52 + 100) * 2;
      rcv.style.height = d.players.length * 52 + 100 + 'px';
      var rdraw = function (pos) {
        var c2 = rcv.getContext('2d');
        c2.setTransform(2, 0, 0, 2, 0, 0);
        var fake = {
          width: rW,
          height: rcv.height / 2,
          getContext: function () {
            return c2;
          }
        };
        raceDraw(fake, d, pal, dark, m, pos);
      };
      if (ST.racePos == null || ST.raceGame !== d.id) {
        ST.racePos = rn - 1;
        ST.raceGame = d.id;
      }
      rdraw(ST.racePos);
      var rplay = doc.getElementById('race-play'),
        rspeed = ST.raceSpeed || 1;
      Array.prototype.forEach.call(doc.querySelectorAll('.rsp'), function (b) {
        b.classList.toggle('on', +b.getAttribute('data-s') === rspeed);
        b.onclick = function () {
          ST.raceSpeed = rspeed = +b.getAttribute('data-s');
          Array.prototype.forEach.call(doc.querySelectorAll('.rsp'), function (x) {
            x.classList.toggle('on', x === b);
          });
        };
      });
      var rrun = function (onEnd) {
        var t0 = Date.now(),
          p0 = ST.racePos >= rn - 1 ? 0 : ST.racePos;
        var step = function () {
          var ts = Date.now();
          var pos = p0 + ((ts - t0) / 900) * rspeed;
          ST.racePos = Math.min(pos, rn - 1);
          rdraw(ST.racePos);
          if (pos < rn - 1) ST.raceRaf = w.setTimeout(step, 33);
          else {
            ST.raceRaf = null;
            rplay.textContent = '▶ play';
            if (onEnd) onEnd();
          }
        };
        ST.raceRaf = w.setTimeout(step, 33);
        rplay.textContent = '⏸ pause';
      };
      rplay.onclick = function () {
        if (ST.raceRaf) {
          w.clearTimeout(ST.raceRaf);
          ST.raceRaf = null;
          rplay.textContent = '▶ play';
        } else rrun();
      };
      var rrec = doc.getElementById('race-rec');
      if (rrec)
        rrec.onclick = function () {
          try {
            if (ST.raceRaf) {
              w.clearTimeout(ST.raceRaf);
              ST.raceRaf = null;
            }
            var mt = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].filter(function (t) {
              return w.MediaRecorder.isTypeSupported(t);
            })[0];
            var rec = new w.MediaRecorder(
                rcv.captureStream(30),
                mt ? { mimeType: mt, videoBitsPerSecond: 4e6 } : undefined
              ),
              chunks = [];
            rec.ondataavailable = function (e) {
              if (e.data && e.data.size) chunks.push(e.data);
            };
            rec.onstop = function () {
              var b = new w.Blob(chunks, { type: 'video/webm' }),
                a = doc.createElement('a');
              a.href = w.URL.createObjectURL(b);
              a.download = d.title + '-score-race.webm';
              doc.body.appendChild(a);
              a.click();
              a.remove();
              rrec.textContent = '✓ saved';
              setTimeout(function () {
                try {
                  rrec.textContent = '⬇ save as video';
                } catch (e) {}
              }, 2500);
            };
            rrec.textContent = '● recording…';
            ST.racePos = 0;
            rdraw(0);
            rec.start();
            setTimeout(function () {
              rrun(function () {
                setTimeout(function () {
                  rec.stop();
                }, 1200);
              });
            }, 400);
          } catch (eR) {
            rrec.textContent = 'video not supported here';
          }
        };
    }
    var pcv = doc.getElementById('pst-cv');
    if (pcv) {
      posterDraw(pcv, d, pal, dark, m);
      var pLbl = function (b, t, t0) {
        b.textContent = t;
        setTimeout(function () {
          try {
            b.textContent = t0;
          } catch (e) {}
        }, 1800);
      };
      var pSave = function (b, blob) {
        var a = doc.createElement('a');
        a.href = w.URL.createObjectURL(blob);
        a.download = d.title + '-poster.png';
        doc.body.appendChild(a);
        a.click();
        a.remove();
        pLbl(b, 'saved as a file', b.textContent);
      };
      var pc1 = doc.getElementById('pst-copy'),
        ps1 = doc.getElementById('pst-save');
      pc1.onclick = function () {
        pcv.toBlob(function (bl) {
          try {
            w.navigator.clipboard.write([new w.ClipboardItem({ 'image/png': bl })]).then(
              function () {
                pLbl(pc1, 'copied \u2713', 'copy');
              },
              function () {
                pSave(pc1, bl);
              }
            );
          } catch (e) {
            pSave(pc1, bl);
          }
        }, 'image/png');
      };
      ps1.onclick = function () {
        pcv.toBlob(function (bl) {
          pSave(ps1, bl);
        }, 'image/png');
      };
    }
    Array.prototype.forEach.call(doc.querySelectorAll('.fpb'), function (b) {
      b.onclick = function () {
        var cn = b.getAttribute('data-fp'),
          on = ST.fpSel === cn ? null : cn;
        ST.fpSel = on;
        Array.prototype.forEach.call(doc.querySelectorAll('.fpg'), function (g) {
          g.style.opacity = on && g.getAttribute('data-fp') !== on ? 0.08 : 1;
        });
        Array.prototype.forEach.call(doc.querySelectorAll('.fpb'), function (x) {
          x.classList.toggle('on', x.getAttribute('data-fp') === on);
        });
      };
    });
    if (ST.fpSel) {
      var fpx = null;
      Array.prototype.forEach.call(doc.querySelectorAll('.fpb'), function (b) {
        if (b.getAttribute('data-fp') === ST.fpSel) fpx = b;
      });
      ST.fpSel = null;
      if (fpx) fpx.click();
    }
    var cmpOpenB = doc.getElementById('cmp-open');
    if (cmpOpenB)
      cmpOpenB.onclick = function () {
        ST.cmpOpen = !ST.cmpOpen;
        ST.menuOpen = false;
        rerender();
        if (ST.cmpOpen) w.scrollTo(0, 0);
      };
    var fhGo = doc.getElementById('fh-go');
    if (fhGo)
      fhGo.onclick = function () {
        var uidsX = d.players
          .map(function (p) {
            return p.uid;
          })
          .filter(Boolean);
        ST.profiles = {};
        ST.fh = { gid: d.id, msg: 'Loading ' + uidsX.length + ' profiles…' };
        rerender();
        Promise.all(uidsX.map(loadProfile))
          .then(function (all) {
            var seen = {},
              games = [];
            all.forEach(function (gs) {
              gs.forEach(function (g) {
                if (!seen[g.id]) {
                  seen[g.id] = 1;
                  games.push(g);
                }
              });
            });
            ST.fh = { gid: d.id, games: games };
            rerender();
          })
          .catch(function (e) {
            ST.fh = { gid: d.id, msg: 'Could not read the profile pages (' + ((e && e.message) || e) + ').' };
            rerender();
          });
      };
    Array.prototype.forEach.call(doc.querySelectorAll('.fht'), function (b) {
      b.onclick = function () {
        ST.fhTitle = b.getAttribute('data-t');
        rerender();
      };
    });
    var fhc = doc.getElementById('c-fh');
    if (fhc && fhModel) attachHover(doc, fhc, fhModel, fhChart);
    Array.prototype.forEach.call(doc.querySelectorAll('#own-tabs button'), function (b) {
      b.onclick = function () {
        ST.ownCorp = b.getAttribute('data-c');
        rerender();
      };
    });
    // chart legends: click a name to show only that line (click again to show all)
    Array.prototype.forEach.call(doc.querySelectorAll('.legend'), function (lg) {
      var card = lg.closest('section'),
        ch = card && card.querySelector('.chart');
      if (!ch || !ch.querySelector('.ser')) return;
      var key = (card.querySelector('h2') || {}).textContent || '';
      var apply = function (sel) {
        ST.iso = ST.iso || {};
        ST.iso[key] = sel;
        ch.classList.toggle('iso', sel != null);
        Array.prototype.forEach.call(ch.querySelectorAll('.ser,.enl'), function (e) {
          e.classList.toggle('on', sel != null && e.getAttribute('data-si') === String(sel));
        });
        Array.prototype.forEach.call(lg.querySelectorAll('span'), function (sp) {
          sp.classList.toggle('off', sel != null && sp.getAttribute('data-si') !== String(sel));
        });
      };
      Array.prototype.forEach.call(lg.querySelectorAll('span'), function (sp) {
        sp.onclick = function () {
          var si = sp.getAttribute('data-si');
          apply(ST.iso && ST.iso[key] === si ? null : si);
        };
      });
      if (ST.iso && ST.iso[key] != null) apply(ST.iso[key]);
    });
    // replay: slider, play, speed
    if (ST.rpTimer) {
      clearInterval(ST.rpTimer);
      ST.rpTimer = null;
    }
    var rpi = doc.getElementById('rp-i');
    if (rpi && d.replay) {
      var rpSet = function (v, sub) {
        v = Math.min(Math.max(v, 0), d.replay.labels.length - 1);
        rpi.value = v;
        ST.rpIdx = v;
        ST.rpGame = d.id;
        ST.rpSub = sub == null ? null : sub;
        var fr = rpFrame(d, v, dark, pal, me, ST.rpSub);
        doc.getElementById('rp-l').textContent = d.replay.labels[v];
        doc.getElementById('rp-map').innerHTML = fr.map;
        doc.getElementById('rp-side').innerHTML = fr.side;
        var cp = doc.getElementById('rp-cap');
        if (cp) {
          cp.innerHTML = capHtml(d, v);
          wireCap();
        }
      };
      var wireCap = function () {
        var TM2 = (ST.tm || []).filter(function (x) {
            return x.f >= 0;
          }),
          cur = function () {
            return +rpi.value;
          };
        var bp = doc.getElementById('rp-cm-p'),
          bn = doc.getElementById('rp-cm-n');
        if (bp)
          bp.onclick = function () {
            var c = TM2.filter(function (x) {
              return x.f < cur();
            });
            if (c.length) rpSet(c[c.length - 1].f);
          };
        if (bn)
          bn.onclick = function () {
            var c = TM2.filter(function (x) {
              return x.f > cur();
            });
            if (c.length) rpSet(c[0].f);
          };
      };
      wireCap();
      var tmGo = doc.getElementById('tm-go');
      if (tmGo)
        tmGo.onclick = function () {
          var TM3 = (ST.tm || []).filter(function (x) {
            return x.f >= 0;
          });
          if (!TM3.length) return;
          var rs =
            doc.querySelector('section[data-key="board-and-replay"]') ||
            doc.querySelector('section[data-key="replay"]');
          var mt = rs && rs.querySelector('.mtb[data-p="replay"]');
          if (mt) mt.click();
          if (rs) {
            if (rs.classList.contains('collapsed')) {
              var tg2 = rs.querySelector('.tg');
              if (tg2) tg2.click();
            }
            var gp = rs.closest('.grp.gcol');
            if (gp) {
              var gh2 = gp.querySelector('.gh');
              if (gh2) gh2.click();
            }
          }
          rpSet(TM3[0].f);
          rs =
            doc.querySelector('section[data-key="board-and-replay"]') ||
            doc.querySelector('section[data-key="replay"]');
          if (rs) rs.scrollIntoView({ block: 'start' });
        };
      var rpStart = function () {
        if (ST.rpTimer) clearInterval(ST.rpTimer);
        ST.rpTimer = setInterval(
          function () {
            if (!doc.getElementById('rp-i')) {
              clearInterval(ST.rpTimer);
              ST.rpTimer = null;
              return;
            }
            if (+rpi.value >= d.replay.labels.length - 1) {
              ST.rpPlay = false;
              clearInterval(ST.rpTimer);
              ST.rpTimer = null;
              doc.getElementById('rp-play').textContent = '▶';
              return;
            }
            rpSet(+rpi.value + 1);
          },
          1400 / (parseFloat(doc.getElementById('rp-sp').value) || 1)
        );
      };
      rpi.oninput = function () {
        rpSet(+rpi.value);
      };
      doc.getElementById('rp-p').onclick = function () {
        rpSet(+rpi.value - 1);
      };
      doc.getElementById('rp-n').onclick = function () {
        rpSet(+rpi.value + 1);
      };
      var evOf = function (k) {
        return (d.replay.ev && d.replay.ev[k]) || [];
      };
      doc.getElementById('rp-mn').onclick = function () {
        ST.rpPlay = false;
        if (ST.rpTimer) {
          clearInterval(ST.rpTimer);
          ST.rpTimer = null;
        }
        doc.getElementById('rp-play').textContent = '▶';
        var k = +rpi.value,
          n = evOf(k).length,
          s = ST.rpSub == null ? n - 1 : ST.rpSub;
        if (s < n - 1) rpSet(k, s + 1);
        else if (k < d.replay.labels.length - 1) rpSet(k + 1, evOf(k + 1).length ? -1 : null);
      };
      doc.getElementById('rp-mp').onclick = function () {
        ST.rpPlay = false;
        if (ST.rpTimer) {
          clearInterval(ST.rpTimer);
          ST.rpTimer = null;
        }
        doc.getElementById('rp-play').textContent = '▶';
        var k = +rpi.value,
          n = evOf(k).length,
          s = ST.rpSub == null ? n - 1 : ST.rpSub;
        if (s > 0) rpSet(k, s - 1);
        else if (s === 0) rpSet(k, -1);
        else if (k > 0) {
          var pn = evOf(k - 1).length;
          rpSet(k - 1, pn ? pn - 1 : null);
        }
      };
      doc.getElementById('rp-sp').onchange = function () {
        if (ST.rpPlay) rpStart();
      };
      doc.getElementById('rp-play').onclick = function () {
        ST.rpPlay = !ST.rpPlay;
        this.textContent = ST.rpPlay ? '⏸' : '▶';
        if (ST.rpPlay) {
          if (+rpi.value >= d.replay.labels.length - 1) rpSet(0);
          rpStart();
        } else if (ST.rpTimer) {
          clearInterval(ST.rpTimer);
          ST.rpTimer = null;
        }
      };
      if (ST.rpPlay) rpStart();
    }
    Array.prototype.forEach.call(doc.querySelectorAll('.pv'), function (b) {
      b.onclick = function () {
        var q = b.getAttribute('data-pv').split(':');
        if (q[0] === 'pl') ST.plView = q[1];
        else ST.cashView = q[1];
        rerender();
      };
    });
    Array.prototype.forEach.call(doc.querySelectorAll('.cm'), function (b) {
      b.onclick = function () {
        ST.chartMode = b.getAttribute('data-cm');
        rerender();
      };
    });
    Array.prototype.forEach.call(doc.querySelectorAll('.km-rp'), function (b) {
      b.onclick = function () {
        ST.rpIdx = +b.getAttribute('data-f');
        ST.rpGame = d.id;
        ST.rpSub = null;
        ST.rpPlay = false;
        rerender();
        try {
          var rs = w.document.querySelector('section[data-key="replay"]');
          if (rs) {
            if (rs.classList.contains('collapsed')) {
              var tg = rs.querySelector('.tg');
              if (tg) tg.click();
            }
            rs.scrollIntoView({ block: 'start' });
          }
        } catch (e13) {}
      };
    });
    var pgc = doc.getElementById('pg-copy');
    if (pgc)
      pgc.onclick = function () {
        var ok = function () {
          pgc.textContent = 'copied ✓';
          setTimeout(function () {
            pgc.textContent = 'copy as text';
          }, 1800);
        };
        try {
          w.navigator.clipboard.writeText(ST.reportText).then(ok, function () {
            w.prompt('Copy this text', ST.reportText);
          });
        } catch (e14) {
          w.prompt('Copy this text', ST.reportText);
        }
      };
    var kma = doc.getElementById('km-all');
    if (kma)
      kma.onclick = function () {
        ST.kmAll = !ST.kmAll;
        rerender();
      };
    // compare card
    var cmpGo = doc.getElementById('cmp-go');
    if (cmpGo) {
      var cmpIn = doc.getElementById('cmp-id');
      cmpIn.oninput = function () {
        ST.cmpTxt = cmpIn.value;
      };
      var cmpRun = function () {
        var ids = String(cmpIn.value)
          .split(/[^0-9]+/)
          .filter(Boolean)
          .filter(function (x, i, a) {
            return a.indexOf(x) === i;
          });
        ST.cmpTxt = ids.join(' ');
        if (!ids.length) return;
        if (ids.indexOf(String(d.id)) >= 0) {
          ST.cmp = { gid: d.id, ids: ids, msg: 'One of those is this game. Enter other game numbers.' };
          rerender();
          return;
        }
        if (ids.length > 3) {
          ST.cmp = { gid: d.id, ids: ids, msg: 'Enter at most three other games.' };
          rerender();
          return;
        }
        loadCompare(w, d, ids);
      };
      cmpGo.onclick = cmpRun;
      cmpIn.onkeydown = function (e) {
        if (e.key === 'Enter') cmpRun();
      };
      var cmpX = doc.getElementById('cmp-x');
      if (cmpX)
        cmpX.onclick = function () {
          ST.cmp = null;
          ST.cmpTxt = '';
          rerender();
        };
      var cc = doc.getElementById('c-cmp');
      if (cc && cModel) attachHover(doc, cc, cModel, cChart);
    }
    // routes card: round picker
    var rts = doc.getElementById('rt-s');
    if (rts && d.routes) {
      var rtCol2 = {};
      d.ticker.forEach(function (t) {
        rtCol2[t.name] = displayColor(t.color, dark);
      });
      var rtMapDraw = function () {
        var box = doc.getElementById('rt-map');
        if (!box) return;
        box.innerHTML = ST.rtMap ? rtMapHtml(d, +rts.value, ST.rtCorp) : '';
        Array.prototype.forEach.call(box.querySelectorAll('.rtc'), function (b) {
          b.onclick = function () {
            ST.rtCorp = b.getAttribute('data-c');
            rtMapDraw();
          };
        });
        var rci = doc.getElementById('rt-ci'),
          cur = box.querySelector('.rtc.cur');
        if (rci && cur)
          rci.onclick = function () {
            var lbl = function (t) {
              try {
                rci.textContent = t;
                setTimeout(function () {
                  try {
                    rci.textContent = 'copy as image';
                  } catch (e) {}
                }, 1800);
              } catch (e) {}
            };
            try {
              routeImage(
                d,
                Math.min(Math.max(+rts.value, 0), d.routes.length - 1),
                cur.getAttribute('data-c'),
                dark
              ).toBlob(function (b) {
                var save = function () {
                  try {
                    var a = w.document.createElement('a');
                    a.href = w.URL.createObjectURL(b);
                    a.download = '18xx-routes.png';
                    w.document.body.appendChild(a);
                    a.click();
                    a.remove();
                    lbl('saved as a file');
                  } catch (e) {
                    lbl('copy failed');
                  }
                };
                try {
                  w.navigator.clipboard.write([new w.ClipboardItem({ 'image/png': b })]).then(function () {
                    lbl('copied \u2713');
                  }, save);
                } catch (e) {
                  save();
                }
              }, 'image/png');
            } catch (e) {
              lbl('copy failed');
            }
          };
      };
      var rtSet = function (v) {
        v = Math.min(Math.max(v, 0), d.routes.length - 1);
        rts.value = v;
        ST.rtIdx = v;
        ST.rtGame = d.id;
        doc.getElementById('rt-b').innerHTML = rtBody(d, v, rtCol2);
        rtMapDraw();
      };
      var rtmb = doc.getElementById('rt-mb');
      if (rtmb)
        rtmb.onclick = function () {
          ST.rtMap = !ST.rtMap;
          rtmb.textContent = ST.rtMap ? '▾ Hide the map sketch' : '🗺 Show the routes on a map sketch';
          rtMapDraw();
        };
      var rtb = doc.getElementById('rt-b');
      if (rtb)
        rtb.onclick = function (e) {
          var showBtn = e.target && e.target.closest ? e.target.closest('.rt-show') : null;
          if (showBtn) {
            ST.rtShow = showBtn.getAttribute('data-k');
            ST.rtMap = true;
            ST.rtCorp = showBtn.getAttribute('data-c');
            var mb2 = doc.getElementById('rt-mb');
            if (mb2) mb2.textContent = '▾ Hide the map sketch';
            rtSet(+rts.value);
            return;
          }
          var stopB = e.target && e.target.closest ? e.target.closest('.rt-stop') : null;
          if (stopB) {
            if (ST.rtAll) ST.rtAll.stop = true;
            return;
          }
          var gameB = e.target && e.target.closest ? e.target.closest('.rt-game') : null;
          if (gameB) {
            var q2 = [];
            d.routes.forEach(function (R) {
              R.corps.forEach(function (c) {
                if (c.act && c.trains.length) q2.push([c.corp, c.act]);
              });
            });
            ST.rtBest = ST.rtBest || {};
            ST.rtAll = { gid: d.id, running: true, stop: false };
            var st2 = function (i) {
              if (i >= q2.length || ST.rtAll.stop || !ST.game || !ST.game.raw) {
                ST.rtAll.running = false;
                try {
                  rtSet(+rts.value);
                } catch (e6) {}
                return;
              }
              var k3 = d.id + '|' + q2[i][0] + '|' + q2[i][1];
              if (ST.rtBest[k3] && ST.rtBest[k3].s !== 'err') return st2(i + 1);
              ST.rtBest[k3] = { s: 'run' };
              bestRun(ST.game.raw, q2[i][0], q2[i][1])
                .then(
                  function (r) {
                    ST.rtBest[k3] = { s: 'ok', best: r.best, paths: r.paths };
                    saveRtb(d);
                  },
                  function (err) {
                    ST.rtBest[k3] = { s: 'err', msg: String((err && err.message) || err) };
                  }
                )
                .then(function () {
                  try {
                    rtSet(+rts.value);
                  } catch (e7) {}
                  setTimeout(function () {
                    st2(i + 1);
                  }, 20);
                });
            };
            try {
              rtSet(+rts.value);
            } catch (e8) {}
            st2(0);
            return;
          }
          var all = e.target && e.target.closest ? e.target.closest('.rt-all') : null;
          if (all) {
            var qs = Array.prototype.map.call(rtb.querySelectorAll('.rt-chk'), function (x) {
              return [x.getAttribute('data-c'), +x.getAttribute('data-a')];
            });
            ST.rtBest = ST.rtBest || {};
            var step = function (i) {
              if (i >= qs.length || !ST.game || !ST.game.raw) return;
              var k2 = d.id + '|' + qs[i][0] + '|' + qs[i][1];
              if (ST.rtBest[k2]) return step(i + 1);
              ST.rtBest[k2] = { s: 'run' };
              try {
                rtSet(+rts.value);
              } catch (e3) {}
              bestRun(ST.game.raw, qs[i][0], qs[i][1])
                .then(
                  function (r) {
                    ST.rtBest[k2] = { s: 'ok', best: r.best, paths: r.paths };
                    saveRtb(d);
                  },
                  function (err) {
                    ST.rtBest[k2] = { s: 'err', msg: String((err && err.message) || err) };
                  }
                )
                .then(function () {
                  try {
                    rtSet(+rts.value);
                  } catch (e4) {}
                  step(i + 1);
                });
            };
            step(0);
            return;
          }
          var b = e.target && e.target.closest ? e.target.closest('.rt-chk') : null;
          if (!b) return;
          var corp = b.getAttribute('data-c'),
            act = +b.getAttribute('data-a'),
            key = d.id + '|' + corp + '|' + act;
          ST.rtBest = ST.rtBest || {};
          if (ST.rtBest[key] || !ST.game || !ST.game.raw) return;
          ST.rtBest[key] = { s: 'run' };
          rtSet(+rts.value);
          bestRun(ST.game.raw, corp, act)
            .then(
              function (r) {
                ST.rtBest[key] = { s: 'ok', best: r.best, paths: r.paths };
                saveRtb(d);
              },
              function (err) {
                ST.rtBest[key] = { s: 'err', msg: String((err && err.message) || err) };
              }
            )
            .then(function () {
              try {
                rtSet(+rts.value);
              } catch (e2) {}
            });
        };
      rtMapDraw();
      rts.onchange = function () {
        rtSet(+rts.value);
      };
      doc.getElementById('rt-p').onclick = function () {
        rtSet(+rts.value - 1);
      };
      doc.getElementById('rt-n').onclick = function () {
        rtSet(+rts.value + 1);
      };
    }
    // game log slider, search and jump (only the list is redrawn)
    var gli = doc.getElementById('gl-i');
    if (gli && d.gameLog) {
      var glSet = function (v) {
        var mx = d.gameLog.rounds.length - 1;
        v = Math.min(Math.max(v, 0), mx);
        gli.value = v;
        ST.glIdx = v;
        ST.glGame = d.id;
        doc.getElementById('gl-l').textContent = d.gameLog.rounds[v].label;
        doc.getElementById('gl-b').innerHTML = glBody(d, v, ST.glQ, glCol, me);
        doc.getElementById('gl-b').scrollTop = 0;
      };
      var glAgain = function () {
        ST.glGame = d.id;
        glSet(+gli.value);
      };
      Array.prototype.forEach.call(doc.querySelectorAll('#gl-k .pill'), function (b) {
        b.onclick = function () {
          var k = b.getAttribute('data-k');
          ST.glGame = d.id;
          ST.glKind = ST.glKind === k ? null : k;
          Array.prototype.forEach.call(doc.querySelectorAll('#gl-k .pill'), function (o) {
            o.classList.toggle('cur', o.getAttribute('data-k') === ST.glKind);
          });
          glAgain();
        };
      });
      var glc = doc.getElementById('gl-c');
      if (glc)
        glc.onchange = function () {
          ST.glGame = d.id;
          ST.glCo = glc.value || null;
          glAgain();
        };
      gli.oninput = function () {
        glSet(+gli.value);
      };
      doc.getElementById('gl-p').onclick = function () {
        glSet(+gli.value - 1);
      };
      doc.getElementById('gl-n').onclick = function () {
        glSet(+gli.value + 1);
      };
      doc.getElementById('gl-q').oninput = function () {
        ST.glQ = this.value;
        ST.glGame = d.id;
        doc.getElementById('gl-b').innerHTML = glBody(d, +gli.value, ST.glQ, glCol, me);
      };
      var glm = doc.getElementById('gl-me');
      if (glm)
        glm.onclick = function () {
          ST.glQ = '';
          doc.getElementById('gl-q').value = '';
          glSet(d.gameLog.meRound);
          var mn = doc.querySelector('#gl-b li.mine');
          if (mn && mn.scrollIntoView) mn.scrollIntoView({ block: 'center' });
        };
    }
    if (!d.tt) {
      glideChanges(w, d, dark);
      // your-turn sound, once per turn
      var turnKey = d.id + ':' + myTurn;
      if (myTurn && ST.turnKey !== turnKey && ST.turnKey != null && soundOn) beep(w);
      ST.turnKey = turnKey;
    }
    doc.getElementById('me').onchange = function () {
      lsSet('xxStats.me', privacyOn() && ST.aliasRev && ST.aliasRev[this.value] ? ST.aliasRev[this.value] : this.value);
      ST.pfPlayer = null;
      ST.feedTab = null;
      rerender();
    };
    doc.getElementById('th').onclick = function () {
      lsSet('xxStats.theme', dark ? 'light' : 'dark');
      rerender();
    };
    var flip = function (k) {
      lsSet(k, lsGet(k) === '1' ? '0' : '1');
    };
    var setPrivacy = function () {
      flip('xxStats.privacy');
      ST.game = null;
      ST.verify = null;
      ST.ttCache = {};
      ST.tt = null;
      ST.ttOpen = false;
      ST.cmp = null;
      ST.fh = null;
      refresh(true);
    };
    doc.getElementById('pv').onclick = setPrivacy;
    doc.getElementById('cbp').onclick = function () {
      flip('xxStats.cb');
      rerender();
    };
    doc.getElementById('hcp').onclick = function () {
      flip('xxStats.hc');
      rerender();
    };
    doc.getElementById('fol').onclick = function () {
      lsSet('xxStats.follow', followOn() ? '0' : '1');
      rerender();
    };
    doc.getElementById('kb').onclick = function () {
      ST.menuOpen = false;
      showKeys(w);
    };
    keyHandler(w, d, setPrivacy);
    doc.getElementById('lrn').onchange = function () {
      var first = !learnLevel() && this.value && lsGet('xxStats.tourDone') !== '1';
      lsSet('xxStats.learn', this.value);
      rerender();
      if (first)
        setTimeout(function () {
          runTour(w, 0);
        }, 300);
    };
    var lrw = doc.getElementById('lr-who');
    if (lrw)
      lrw.onchange = function () {
        ST.lrWho = this.value;
        rerender();
      };
    doc.getElementById('tour-b').onclick = function () {
      ST.menuOpen = false;
      var mn4 = doc.getElementById('mn');
      if (mn4) mn4.open = false;
      runTour(w, 0);
    };
    doc.getElementById('lrt').onclick = function () {
      ST.menuOpen = false;
      var mn3 = doc.getElementById('mn');
      if (mn3) mn3.open = false;
      showLearn(w, d);
    };
    doc.getElementById('gls').onclick = function () {
      ST.menuOpen = false;
      var mn2 = doc.getElementById('mn');
      if (mn2) mn2.open = false;
      showGlossary(w, d);
    };
    doc.getElementById('bgl').onclick = function () {
      var bk = lsGet('xxStats.layoutBackup');
      if (bk) {
        try {
          localStorage.setItem('xxStats.layout2.live', bk);
          localStorage.removeItem('xxStats.layoutBackup');
        } catch (eB) {}
      } else {
        try {
          localStorage.setItem(
            'xxStats.layoutBackup',
            localStorage.getItem('xxStats.layout2.live') || JSON.stringify(loadLayout('live'))
          );
        } catch (eB2) {}
        saveLayout('live', JSON.parse(JSON.stringify(BEGIN_LAYOUT)));
        if (!learnLevel()) lsSet('xxStats.learn', 'beginner');
      }
      rerender();
    };
    addXi(w, d);
    redFlags(w, d, me);
    doc.body.onclick = function (ev) {
      var xb = ev.target.closest && ev.target.closest('.xi');
      if (xb) {
        ev.stopPropagation();
        showTerm(w, d, xb.getAttribute('data-t'), xb);
        return;
      }
      var rw = ev.target.closest && ev.target.closest('.rwhy');
      if (rw) {
        ev.stopPropagation();
        showPop(
          w,
          rw,
          routeWhy(d, rw.getAttribute('data-s'), rw.getAttribute('data-r'), rw.getAttribute('data-t')),
          460
        );
        return;
      }
      if (!learnLevel() || (ev.target.closest && ev.target.closest('a,button,input,select'))) return;
      var li = ev.target.closest && ev.target.closest('ul.feed li');
      if (!li || li.classList.contains('head')) return;
      var gm = li.querySelector('.gm'),
        txt = (gm || li).textContent,
        why = whyLine(d, txt.replace(/^\s*(SR|OR) [\d.]+\s*/, ''));
      showPop(
        w,
        li,
        '<b>Why did that happen?</b><p style="color:var(--text-primary)">' +
          esc(txt.replace(/\s*↗\s*$/, '')) +
          '</p><p>' +
          esc(why || 'No explanation for this kind of line yet. The 📖 Glossary (key G) may help.') +
          '</p>',
        380
      );
    };
    var de = doc.documentElement;
    de.__xxD = d;
    if (!de.__mkDeleg) {
      de.__mkDeleg = 1;
      var showSq = function (ev, pin) {
        var cell = ev.target.closest && ev.target.closest('.mk .mc[data-r]');
        if (!cell) return;
        var box = cell.closest('.mk').parentNode.querySelector('.mkinfo');
        if (!box) return;
        if (!pin && box.__pinned) return;
        box.innerHTML = explainSquare(de.__xxD, +cell.getAttribute('data-r'), +cell.getAttribute('data-c'));
        if (pin) {
          box.__pinned = true;
          Array.prototype.forEach.call(cell.parentNode.querySelectorAll('.mc.sel'), function (x) {
            x.classList.remove('sel');
          });
          cell.classList.add('sel');
        }
      };
      doc.addEventListener('mouseover', function (ev) {
        showSq(ev, false);
      });
      doc.addEventListener('click', function (ev) {
        showSq(ev, true);
      });
    }
    var mn = doc.getElementById('mn');
    if (mn)
      mn.ontoggle = function () {
        ST.menuOpen = mn.open;
      };
    doc.onclick = function (ev) {
      if (ST.menuOpen && mn && !ev.target.closest('#mn')) {
        mn.open = false;
        ST.menuOpen = false;
      }
    };
    var giEl = doc.getElementById('gi');
    if (giEl)
      giEl.oninput = function () {
        ST.giVal = giEl.value;
      };
    var cpi = doc.getElementById('cpi');
    if (cpi)
      cpi.onclick = function () {
        var lbl = function (t) {
          try {
            cpi.textContent = t;
            setTimeout(function () {
              try {
                cpi.textContent = d.finished ? 'copy share card' : 'copy as image';
              } catch (e) {}
            }, 1800);
          } catch (e) {}
        };
        try {
          shareImage(
            d,
            ranked,
            pal,
            dark,
            m,
            me,
            d.finished && ST.badgesFor && ST.badgesFor.id === d.id ? ST.badgesFor.list : null
          ).toBlob(function (b) {
            var save = function () {
              try {
                var a = w.document.createElement('a');
                a.href = w.URL.createObjectURL(b);
                a.download = d.finished ? '18xx-result.png' : '18xx-standings.png';
                w.document.body.appendChild(a);
                a.click();
                a.remove();
                lbl('saved as a file');
              } catch (e) {
                lbl('copy failed');
              }
            };
            try {
              w.navigator.clipboard.write([new w.ClipboardItem({ 'image/png': b })]).then(function () {
                lbl('copied \u2713');
              }, save);
            } catch (e) {
              save();
            }
          }, 'image/png');
        } catch (e) {
          lbl('copy failed');
        }
      };
    var cpb = doc.getElementById('cp');
    if (cpb)
      cpb.onclick = function () {
        var lines = [d.title + (privacyOn() ? '' : ' #' + d.id) + ' · ' + d.roundLabel + ' · phase ' + d.phase];
        ranked.forEach(function (p, i) {
          lines.push(i + 1 + '. ' + p.name + ' ' + m(p.value) + ' (cash ' + m(p.cash) + ')');
        });
        var px = d.ticker
          .filter(function (tk) {
            return !tk.closed;
          })
          .map(function (tk) {
            return tk.name + ' ' + m(tk.price);
          });
        if (px.length) lines.push('Share prices: ' + px.join(', '));
        copyText(w, lines.join('\n'), cpb);
      };
    var fdt = doc.getElementById('fd-tabs');
    if (fdt)
      fdt.onclick = function (ev) {
        var b2 = ev.target.closest('button');
        if (!b2) return;
        ST.feedTab = b2.getAttribute('data-t');
        ['latest', 'since'].forEach(function (k) {
          var el = doc.getElementById('fd-' + k);
          if (el) el.hidden = k !== ST.feedTab;
        });
        Array.prototype.forEach.call(fdt.querySelectorAll('button'), function (x) {
          x.className = x === b2 ? 'on' : '';
        });
      };
    // the header shrinks to one line once you scroll
    var hdr = doc.querySelector('header');
    w.onscroll = function () {
      var hd = doc.querySelector('header');
      if (hd) hd.classList.toggle('compact', (w.scrollY || 0) > 30);
    };
    if (hdr && (w.scrollY || 0) > 30) hdr.classList.add('compact');
    doc.getElementById('snd').onclick = function () {
      if (soundOn && armed) {
        lsSet('xxStats.sound', '0');
      } else {
        lsSet('xxStats.sound', '1');
        try {
          if (!w.__xxAudio) w.__xxAudio = new (w.AudioContext || w.webkitAudioContext)();
          w.__xxAudio.resume();
          beep(w);
        } catch (e) {}
      }
      rerender();
    };
    var seenBtn = doc.getElementById('seen');
    var markSeen = function () {
      ST.lookId = ST.maxFeedId;
    };
    if (seenBtn)
      seenBtn.onclick = function () {
        markSeen();
        rerender();
      };
    doc.documentElement.onmouseleave = markSeen; // leaving the window counts as having looked
    doc.getElementById('rf').onclick = function () {
      refresh(true);
    };
    var ttb = doc.getElementById('tt');
    if (ttb)
      ttb.onclick = function () {
        if (ST.ttOpen) {
          if (ST.tt) {
            ttExit();
          } else {
            ST.ttOpen = false;
            rerender();
          }
        } else {
          ST.ttOpen = true;
          rerender();
        }
      };
    var tti = doc.getElementById('tt-i');
    if (tti) {
      var ttLast = ST.rounds.length - 1,
        ttCur = function () {
          return ST.tt ? ST.tt.idx : ttLast;
        };
      tti.oninput = function () {
        var v = +tti.value;
        doc.getElementById('tt-l').textContent = v >= ttLast ? 'Now' : 'the game after ' + ST.rounds[v].label;
      };
      tti.onchange = function () {
        doc.getElementById('tt-l').textContent = 'loading…';
        ttGo(+tti.value);
      };
      doc.getElementById('tt-p').onclick = function () {
        doc.getElementById('tt-l').textContent = 'loading…';
        ttGo(ttCur() - 1);
      };
      doc.getElementById('tt-n').onclick = function () {
        doc.getElementById('tt-l').textContent = 'loading…';
        ttGo(ttCur() + 1);
      };
      var ttx = doc.getElementById('tt-x');
      if (ttx)
        ttx.onclick = function () {
          ttExit();
        };
    }
    var szSet = function (v, parts) {
      try {
        if (v) localStorage.setItem('xxStats.size', v);
        else localStorage.removeItem('xxStats.size');
      } catch (eS) {}
      if (parts) snapRight(w, parts);
      rerender();
    };
    doc.getElementById('sz-h').onclick = function () {
      szSet('half', 2);
    };
    doc.getElementById('sz-t').onclick = function () {
      szSet('third', 3);
    };
    var sza = doc.getElementById('sz-a');
    if (sza)
      sza.onclick = function () {
        szSet(null, 0);
      };
    var lco = doc.getElementById('lc-open');
    if (lco)
      lco.onclick = function () {
        ST.lcOpen = !ST.lcOpen;
        ST.menuOpen = false;
        rerender();
        try {
          w.scrollTo(0, 0);
        } catch (eT) {}
      };
    var zoomBy = function (dz) {
      var z = Math.min(1.5, Math.max(0.8, (parseFloat(lsGet('xxStats.zoom')) || 1) + dz));
      lsSet('xxStats.zoom', String(Math.round(z * 100) / 100));
      doc.body.style.zoom = String(z);
    };
    var nwb = doc.getElementById('nw');
    if (nwb)
      nwb.onclick = function () {
        try {
          localStorage.setItem('xxStats.wide', lsGet('xxStats.wide') === '1' ? '0' : '1');
        } catch (e12) {}
        rerender();
      };
    var shv = doc.getElementById('sh-v');
    if (shv)
      shv.onclick = function () {
        var lab = function (x) {
          shv.textContent = x;
          setTimeout(function () {
            shv.textContent = '🔗';
          }, 1800);
        };
        try {
          var pay = { l: loadLayout('live'), r: loadLayout('review') };
          var url =
            ST.origin +
            '/game/' +
            d.id +
            '#xxv=' +
            encodeURIComponent(
              btoa(
                unescape(
                  encodeURIComponent(
                    JSON.stringify({
                      l: { o: pay.l.order, c: pay.l.collapsed },
                      r: { o: pay.r.order, c: pay.r.collapsed }
                    })
                  )
                )
              )
            );
          var done = function () {
            lab('copied ✓');
          };
          try {
            w.navigator.clipboard.writeText(url).then(done, function () {
              w.prompt('Copy this link', url);
            });
          } catch (e9) {
            w.prompt('Copy this link', url);
          }
        } catch (e10) {
          lab('failed');
        }
      };
    doc.getElementById('zo').onclick = function () {
      zoomBy(-0.1);
    };
    doc.getElementById('zi').onclick = function () {
      zoomBy(0.1);
    };
    doc.body.style.zoom = String(parseFloat(lsGet('xxStats.zoom')) || 1);
    var updA = doc.getElementById('upd');
    if (updA)
      updA.onclick = function (ev) {
        ev.preventDefault();
        updateNow(updA);
      };
    doc.getElementById('gf').onsubmit = function (ev) {
      ev.preventDefault();
      ST.giVal = '';
      ST.menuOpen = false;
      var mm = String(doc.getElementById('gi').value).match(/(\d{3,})/);
      if (mm) {
        ST.gameId = mm[1];
        ST.pfPlayer = null;
        w.document.body.innerHTML = '<p style="padding:20px">Loading game ' + mm[1] + '…</p>';
        refresh(true);
      }
    };
    function drawPf(i) {
      ST.pfPlayer = i;
      var el = doc.getElementById('c-pf');
      if (!el) return;
      var pf = d.portfolio[i];
      var model = {
        labels: pf.labels,
        fmt: m,
        series: [{ name: 'Cash', color: dark ? '#6b6a64' : '#b9b8b2', muted: true, values: pf.cash }]
          .concat(
            pf.priv.some(function (v) {
              return v;
            })
              ? [{ name: 'Privates', color: dark ? '#8a7d5c' : '#c9b98f', muted: true, values: pf.priv }]
              : []
          )
          .concat(
            pf.other.some(function (v) {
              return v;
            })
              ? [{ name: 'Other', color: dark ? '#5f7d8a' : '#9fb8c4', muted: true, values: pf.other }]
              : []
          )
          .concat(pf.series)
      };
      var ext = pfExtent(d);
      var ch = stackedArea(model, { dark: dark, title: pf.name + ' portfolio', yMax: ext.max, yMin: ext.min });
      el.innerHTML = legend(model.series, dark) + ch.svg + '<div class="tip"></div>';
      attachHover(
        doc,
        el,
        model,
        ch,
        function (k) {
          var tot = model.series.reduce(function (a, s) {
            return a + (s.values[k] || 0);
          }, 0);
          return (
            '<div class="r" style="margin-top:3px;border-top:1px solid var(--grid);padding-top:3px"><span>Total</span><span><b>' +
            esc(m(tot)) +
            '</b></span></div>'
          );
        },
        true
      );
      Array.prototype.forEach.call(doc.querySelectorAll('#pf-tabs button'), function (b) {
        b.className = +b.getAttribute('data-i') === i ? 'on' : '';
      });
    }
    var tabs = doc.getElementById('pf-tabs');
    if (tabs) {
      tabs.onclick = function (ev) {
        var b = ev.target.closest('button');
        if (b) drawPf(+b.getAttribute('data-i'));
      };
      drawPf(pfSel);
    }
  }

  // ---------- Layout: collapse and reorder sections, remembered per mode ----------------
  // Two layouts are kept in this browser: 'live' (game in progress) and 'review' (finished game).
  // Cards live in sections. Related cards are merged into one card with tabs, and sections are shown in groups.
  var MERGES = [
    {
      title: { live: 'Standings', review: 'Result' },
      parts: [
        ['standings', 'Standings'],
        ['score-range', 'Score range'],
        ['badges', 'Badges'],
        ['post-game-report', 'Report']
      ]
    },
    {
      title: 'Decisions review',
      parts: [
        ['withholding-vs-paying-out', 'Payout or withhold'],
        ['withholds-in-detail', 'Withholds in detail'],
        ['dividend-decisions-in-hindsight', 'Hindsight'],
        ['share-sale-timing', 'Share sales'],
        ['route-mistakes', 'Route mistakes']
      ]
    },
    {
      title: 'Train history',
      parts: [
        ['train-timing', 'Timing'],
        ['train-purchases', 'Purchases']
      ]
    },
    {
      title: 'Compare',
      parts: [
        ['compare-with-another-game', 'Another game'],
        ['friends-over-time', 'Friends']
      ]
    },
    {
      title: 'Board and replay',
      parts: [
        ['replay', 'Replay'],
        ['tile-lay-map', 'Tile-lay map']
      ]
    },
    {
      title: 'Company profit and loss',
      parts: [
        ['company-profit-and-loss', 'Profit and loss'],
        ['track-spending-vs-revenue', 'Track spending']
      ]
    },
    {
      title: 'Stock market',
      parts: [
        ['stock-market', 'Price grid'],
        ['market-movement', 'Last round']
      ]
    }
  ];
  var GROUPS = {
    live: [
      {
        id: 'now',
        title: 'Now',
        keys: [
          'now',
          'your-turn-explained',
          'watch-outs',
          'what-just-happened',
          'standings',
          'stock-round-helper',
          'threat-radar',
          'pressure-gauge',
          'game-end-clock'
        ]
      },
      {
        id: 'companies',
        title: 'Companies',
        keys: [
          'stock-ticker',
          'stock-market',
          'market-heat-map',
          'market-flight-paths',
          'corporations',
          'loans-shorts-and-takeovers',
          'company-timeline',
          'share-price',
          'company-revenue-per-operating-round',
          'ownership-over-time',
          'ownership-streamgraph',
          'who-holds-what',
          'valuation',
          'company-report-cards',
          'minors-private-companies'
        ]
      },
      {
        id: 'trains',
        title: 'Trains & board',
        keys: [
          'trains-phases-bank',
          'routes-revenue',
          'money-map',
          'stations-explained',
          'train-history',
          'train-flows',
          'train-graveyard',
          'tile-manifest'
        ]
      },
      {
        id: 'money',
        title: 'Money',
        keys: [
          'company-profit-and-loss',
          'cash-flow-per-player',
          'where-the-money-came-from',
          'money-flow',
          'portfolios'
        ]
      },
      {
        id: 'history',
        title: 'Players & history',
        keys: [
          'player-value-over-time',
          'rank-bump-chart',
          'score-race',
          'game-poster',
          'key-moments',
          'board-and-replay',
          'game-log',
          'president-changes',
          'priority-deal-tracker',
          'turn-pacing'
        ]
      },
      {
        id: 'analysis',
        title: 'Analysis',
        keys: [
          'decisions-review',
          'decision-score',
          'style-fingerprint',
          'what-if-lines',
          'what-if-sandbox',
          'career',
          'teaching-moments',
          'learning-report',
          'game-info'
        ]
      }
    ],
    review: [
      {
        id: 'now',
        title: 'Result',
        keys: [
          'result',
          'game-poster',
          'teaching-moments',
          'learning-report',
          'player-value-over-time',
          'rank-bump-chart',
          'score-race',
          'key-moments'
        ]
      },
      {
        id: 'history',
        title: 'Players & history',
        keys: ['board-and-replay', 'game-log', 'president-changes', 'priority-deal-tracker', 'turn-pacing']
      },
      {
        id: 'analysis',
        title: 'Analysis',
        keys: [
          'decision-score',
          'style-fingerprint',
          'what-if-lines',
          'what-if-sandbox',
          'career',
          'decisions-review',
          'pressure-gauge'
        ]
      },
      {
        id: 'money',
        title: 'Money',
        keys: [
          'company-profit-and-loss',
          'cash-flow-per-player',
          'where-the-money-came-from',
          'money-flow',
          'portfolios',
          'valuation'
        ]
      },
      {
        id: 'companies',
        title: 'Companies',
        keys: [
          'stock-ticker',
          'stock-market',
          'market-heat-map',
          'market-flight-paths',
          'corporations',
          'loans-shorts-and-takeovers',
          'company-timeline',
          'share-price',
          'company-revenue-per-operating-round',
          'ownership-over-time',
          'ownership-streamgraph',
          'who-holds-what',
          'company-report-cards',
          'minors-private-companies'
        ]
      },
      {
        id: 'trains',
        title: 'Trains & board',
        keys: [
          'trains-phases-bank',
          'routes-revenue',
          'money-map',
          'stations-explained',
          'train-history',
          'train-flows',
          'train-graveyard',
          'tile-manifest',
          'game-info'
        ]
      }
    ]
  };
  var DEFAULT_GC = { live: ['money', 'history', 'analysis'], review: ['money', 'companies', 'trains'] };
  // layout: a card's key from its title, the keys in a mode, and loading and saving the order the user chose
  function slug(txt) {
    return String(txt)
      .toLowerCase()
      .replace(/&/g, ' ')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  }
  function layoutKeys(mode) {
    var o = [];
    GROUPS[mode].forEach(function (g) {
      g.keys.forEach(function (k) {
        o.push(k);
      });
    });
    return o;
  }
  function loadLayout(mode) {
    try {
      var v = JSON.parse(localStorage.getItem('xxStats.layout2.' + mode) || 'null');
      if (v && v.order) {
        var dk = layoutKeys(mode);
        dk.forEach(function (k, i) {
          if (v.order.indexOf(k) >= 0) return;
          var at = -1;
          for (var j = i - 1; j >= 0 && at < 0; j--) at = v.order.indexOf(dk[j]);
          v.order.splice(at + 1, 0, k);
        });
        v.collapsed = v.collapsed || [];
        v.gc = v.gc || [];
        v.dock = Array.isArray(v.dock)
          ? v.dock
              .filter(function (k) {
                return layoutKeys(mode).indexOf(k) >= 0;
              })
              .slice(0, 3)
          : [];
        return v;
      }
    } catch (e) {}
    return {
      order: layoutKeys(mode),
      collapsed: ['minors-private-companies', 'tile-manifest', 'game-info'],
      gc: DEFAULT_GC[mode].slice(),
      dock: []
    };
  }
  function saveLayout(mode, lay) {
    try {
      localStorage.setItem('xxStats.layout2.' + mode, JSON.stringify(lay));
    } catch (e) {}
  }
  // Layout as one line of text: 18xx-JNNstats:L1;v=<version>;live.o=…;live.c=…;live.g=…;live.d=…;review.o=…  (o order, c collapsed, g folded sections, d dock)
  var LC_PREFIX = '18xx-JNNstats:L1';
  // the layout as one line of text, to copy to another browser
  function buildLayoutCode() {
    var parts = [LC_PREFIX, 'v=' + VERSION];
    ['live', 'review'].forEach(function (mode) {
      var L = loadLayout(mode);
      parts.push(
        mode + '.o=' + L.order.join(','),
        mode + '.c=' + L.collapsed.join(','),
        mode + '.g=' + L.gc.join(','),
        mode + '.d=' + (L.dock || []).join(',')
      );
    });
    return parts.join(';');
  }
  // read a layout code back
  function parseLayoutCode(txt) {
    var out = { v: null, modes: {} },
      bits = String(txt || '')
        .trim()
        .replace(/\s+/g, '')
        .split(';');
    if (bits[0] !== LC_PREFIX)
      return { err: 'This does not look like an 18xx-JNNstats layout code (it should start with ' + LC_PREFIX + ').' };
    if (bits.length > 14) return { err: 'The layout code is longer than expected.' };
    var okList = function (s) {
      var a = s === '' ? [] : s.split(',');
      return a.length <= 80 &&
        a.every(function (k) {
          return /^[a-z0-9-]{1,60}$/.test(k);
        })
        ? a
        : null;
    };
    for (var i = 1; i < bits.length; i++) {
      var eq = bits[i].indexOf('=');
      if (eq < 0) return { err: 'A part of the code is broken: ' + bits[i].slice(0, 30) };
      var k = bits[i].slice(0, eq),
        v = bits[i].slice(eq + 1);
      if (k === 'v') {
        if (!/^\d+(\.\d+){1,3}$/.test(v)) return { err: 'The version in the code is not valid.' };
        out.v = v;
        continue;
      }
      var m = /^(live|review)\.([ocgd])$/.exec(k);
      if (!m) continue;
      var a = okList(v);
      if (!a) return { err: 'The list ' + k + ' contains something that is not a card name.' };
      (out.modes[m[1]] = out.modes[m[1]] || {})[m[2]] = a;
    }
    if (!Object.keys(out.modes).length) return { err: 'The code has no layout in it.' };
    return out;
  }
  // use a layout code that was pasted in
  function applyLayoutCode(parsed) {
    Object.keys(parsed.modes).forEach(function (mode) {
      var P = parsed.modes[mode],
        known = layoutKeys(mode),
        gids = GROUPS[mode].map(function (g) {
          return g.id;
        });
      var order = (P.o || []).filter(function (k) {
        return known.indexOf(k) >= 0;
      });
      known.forEach(function (k) {
        if (order.indexOf(k) < 0) order.push(k);
      });
      saveLayout(mode, {
        order: order,
        collapsed: (P.c || []).filter(function (k) {
          return known.indexOf(k) >= 0;
        }),
        gc: (P.g || []).filter(function (g) {
          return gids.indexOf(g) >= 0;
        }),
        dock: (P.d || [])
          .filter(function (k) {
            return known.indexOf(k) >= 0;
          })
          .slice(0, 3)
      });
    });
    ST.mt = {};
  }
  // a note on how old a layout code is compared with this version
  function lcNote(v) {
    if (!v) return 'No version in this code.';
    if (v === VERSION) return 'Made with this version (' + v + ').';
    var a = v.split('.').map(Number),
      b = VERSION.split('.').map(Number),
      older = false;
    for (var i = 0; i < 3; i++) {
      if ((a[i] || 0) !== (b[i] || 0)) {
        older = (a[i] || 0) < (b[i] || 0);
        break;
      }
    }
    return older
      ? 'Made with an older version (' +
          v +
          '; you run ' +
          VERSION +
          '). Cards added since then go to their usual place.'
      : 'Made with a newer version (' + v + '; you run ' + VERSION + '). Cards this version does not have are ignored.';
  }
  // One colour per entity everywhere: a company name in a table cell gets its swatch, a player name gets the player's dot
  function decorateNames(doc, d, pal, dark) {
    var comp = {},
      pl = {};
    d.ticker.forEach(function (t) {
      comp[t.name] = t.color;
    });
    d.players.forEach(function (p) {
      pl[p.name] = pal[p.idx % pal.length];
    });
    Array.prototype.forEach.call(doc.querySelectorAll('td, th'), function (c) {
      if (c.querySelector('.sw,.cp,svg')) return;
      var kids = c.children,
        txt = c.textContent.trim();
      if (!txt || txt.length > 30) return;
      if (kids.length > 1 || (kids.length === 1 && !/^(B|A|STRONG)$/.test(kids[0].tagName))) return;
      var sw = null;
      if (Object.prototype.hasOwnProperty.call(comp, txt))
        sw = '<i class="sw" style="background:' + displayColor(comp[txt] || '#999', dark) + '"></i>';
      else if (Object.prototype.hasOwnProperty.call(pl, txt))
        sw = '<i class="sw" style="background:' + pl[txt] + ';border-radius:50%"></i>';
      if (sw) c.insertAdjacentHTML('afterbegin', sw);
    });
  }
  // put the cards in the groups and order of the saved layout, with the collapsed and pinned ones as saved
  function applyLayout(w, mode) {
    var doc = w.document,
      main = doc.querySelector('main');
    if (!main) return;
    var lay = loadLayout(mode),
      groups = GROUPS[mode];
    var secKey = function (sec) {
      var h2 = sec.querySelector('h2');
      return h2 ? slug(h2.textContent) : '';
    };
    var bySlug = function () {
      var o = {};
      Array.prototype.forEach.call(main.children, function (el) {
        if (el.tagName === 'SECTION') o[secKey(el)] = el;
      });
      return o;
    };
    // merge related cards into one card with tabs
    ST.mt = ST.mt || {};
    MERGES.forEach(function (mg) {
      var all = bySlug(),
        have = mg.parts.filter(function (p) {
          return all[p[0]];
        });
      if (!have.length) return;
      var title = typeof mg.title === 'string' ? mg.title : mg.title[mode],
        key = slug(title);
      var host = doc.createElement('section');
      host.className = 'card wide merged';
      host.setAttribute('data-merged', key);
      var cur =
        ST.mt[key] &&
        have.some(function (p) {
          return p[0] === ST.mt[key];
        })
          ? ST.mt[key]
          : have[0][0];
      var tabs =
        have.length > 1
          ? '<div class="tabs mtabs">' +
            have
              .map(function (p) {
                return (
                  '<button class="pill mtb' +
                  (p[0] === cur ? ' cur' : '') +
                  '" data-p="' +
                  p[0] +
                  '">' +
                  p[1] +
                  '</button>'
                );
              })
              .join('') +
            '</div>'
          : '';
      host.innerHTML = '<h2>' + title + '</h2>' + tabs;
      var first = all[have[0][0]];
      first.parentNode.insertBefore(host, first);
      have.forEach(function (p) {
        var src = all[p[0]],
          pane = doc.createElement('div');
        pane.className = 'mpane';
        pane.setAttribute('data-p', p[0]);
        if (p[0] !== cur) pane.hidden = true;
        Array.prototype.slice.call(src.children).forEach(function (ch) {
          if (ch.tagName !== 'H2') pane.appendChild(ch);
        });
        host.appendChild(pane);
        src.parentNode.removeChild(src);
      });
      Array.prototype.forEach.call(host.querySelectorAll('.mtb'), function (b) {
        b.onclick = function () {
          var k = b.getAttribute('data-p');
          ST.mt[key] = k;
          Array.prototype.forEach.call(host.querySelectorAll('.mtb'), function (x) {
            x.classList.toggle('cur', x === b);
          });
          Array.prototype.forEach.call(host.querySelectorAll('.mpane'), function (x) {
            x.hidden = x.getAttribute('data-p') !== k;
          });
        };
      });
    });
    var secs = Array.prototype.slice.call(main.children).filter(function (el) {
      return el.tagName === 'SECTION';
    });
    secs.forEach(function (sec) {
      var h2 = sec.querySelector('h2');
      if (!h2) return;
      var key = slug(h2.textContent);
      sec.setAttribute('data-key', key);
      var stEl = h2.querySelector('.st'),
        title = stEl ? stEl.innerHTML : h2.innerHTML;
      h2.className = 'sh';
      h2.innerHTML =
        '<span class="grip" title="Drag to move">⠿</span><button class="tg" title="Collapse / expand" aria-expanded="true">▾</button><span class="st">' +
        title +
        '</span>' +
        '<span class="mv"><button data-mv="-1" title="Move up">▲</button><button data-mv="1" title="Move down">▼</button></span><button class="pn' +
        (lay.dock.indexOf(key) >= 0 ? ' on' : '') +
        '" data-pin="1" title="' +
        (lay.dock.indexOf(key) >= 0
          ? 'Unpin from the dock'
          : 'Pin to the dock: stays at the top while the rest scrolls (up to 3 cards)') +
        '">📌</button>';
      if (lay.collapsed.indexOf(key) >= 0) {
        sec.classList.add('collapsed');
        h2.querySelector('.tg').textContent = '▸';
        h2.querySelector('.tg').setAttribute('aria-expanded', 'false');
      }
      // long introductions fold behind a small "i" button
      Array.prototype.forEach.call(
        sec.querySelectorAll(':scope > p.sub, :scope > .mpane > p.sub:first-child'),
        function (sub) {
          if (sub.textContent.length > 120 && !sub.querySelector('*')) {
            var txt = sub.textContent,
              cut = txt.indexOf('. '),
              short = cut > 20 && cut < 160 ? txt.slice(0, cut + 1) : txt.slice(0, 110).replace(/\s+\S*$/, '') + '…';
            sub.innerHTML =
              '<span class="sfull" hidden></span><span class="sshort"></span> <button class="lnk sinfo" title="Show or hide the full explanation">more</button>';
            sub.querySelector('.sfull').textContent = txt;
            sub.querySelector('.sshort').textContent = short;
            sub.querySelector('.sinfo').onclick = function () {
              var f = sub.querySelector('.sfull'),
                s = sub.querySelector('.sshort');
              f.hidden = !f.hidden;
              s.hidden = !f.hidden;
              this.textContent = f.hidden ? 'more' : 'less';
            };
          }
        }
      );
    });
    // build the groups
    var rank = function (k) {
      var i = lay.order.indexOf(k);
      return i < 0 ? 999 : i;
    };
    var gOf = {};
    groups.forEach(function (g) {
      g.keys.forEach(function (k) {
        gOf[k] = g.id;
      });
    });
    var bodies = {};
    groups.forEach(function (g) {
      var wrap = doc.createElement('div');
      wrap.className = 'grp';
      wrap.setAttribute('data-g', g.id);
      var col = lay.gc.indexOf(g.id) >= 0;
      if (col) wrap.classList.add('gcol');
      wrap.innerHTML =
        '<div class="gh" role="button" tabindex="0" aria-expanded="' +
        !col +
        '"><span class="gt">' +
        (col ? '▸' : '▾') +
        '</span> ' +
        g.title +
        ' <small class="gn"></small></div><div class="gb"></div>';
      main.appendChild(wrap);
      bodies[g.id] = wrap.querySelector('.gb');
    });
    secs
      .slice()
      .sort(function (a, b) {
        return rank(a.getAttribute('data-key')) - rank(b.getAttribute('data-key'));
      })
      .forEach(function (sec) {
        var gid = gOf[sec.getAttribute('data-key')] || groups[groups.length - 1].id;
        bodies[gid].appendChild(sec);
      });
    // Follow the round: in a live game the cards that matter in this kind of round move up into Now,
    // just below the Now card. Only the screen changes; the saved order is kept (see persist).
    var FOLLOW = {
      sr: ['stock-round-helper', 'stock-market', 'valuation'],
      or: ['corporations', 'trains-phases-bank', 'routes-revenue'],
      other: ['minors-private-companies']
    };
    if (mode === 'live' && followOn() && ST.roundKind && bodies.now) {
      var nowCard =
          bodies.now.querySelector('section[data-key="watch-outs"]') ||
          bodies.now.querySelector('section[data-key="now"]'),
        anchor = nowCard ? nowCard.nextSibling : bodies.now.firstChild;
      FOLLOW[ST.roundKind].forEach(function (k) {
        if (lay.dock.indexOf(k) >= 0) return;
        var sx = main.querySelector('section[data-key="' + k + '"]');
        if (!sx) return;
        sx.setAttribute('data-follow', '1');
        var stx = sx.querySelector('h2 .st');
        if (stx)
          stx.insertAdjacentHTML(
            'beforeend',
            '<span class="foltag" title="Moved up for this kind of round (Follow the round, in the ⋯ menu). Your own card order is kept.">this round</span>'
          );
        bodies.now.insertBefore(sx, anchor);
      });
    }
    // the dock: pinned cards live inside the sticky header, so they stay put while everything below scrolls
    var hdrEl = doc.querySelector('header'),
      dock = null;
    if (hdrEl && lay.dock.length) {
      dock = doc.createElement('div');
      dock.id = 'dock';
      if (ST.dockCol) dock.classList.add('cl');
      dock.innerHTML =
        '<div class="dkh"><span>📌 Dock</span><button class="lnk" id="dk-t">' +
        (ST.dockCol ? 'show' : 'hide') +
        '</button></div><div class="dkb"></div>';
      var dkb = dock.querySelector('.dkb');
      lay.dock.forEach(function (k) {
        var s2 = main.querySelector('section[data-key="' + k + '"]');
        if (s2) {
          dkb.appendChild(s2);
          s2.classList.add('docked');
        }
      });
      if (dkb.children.length) hdrEl.appendChild(dock);
      else dock = null;
      if (dock)
        dock.querySelector('#dk-t').onclick = function () {
          ST.dockCol = !ST.dockCol;
          dock.classList.toggle('cl', ST.dockCol);
          this.textContent = ST.dockCol ? 'show' : 'hide';
        };
    }
    groups.forEach(function (g) {
      var wrap = main.querySelector('.grp[data-g="' + g.id + '"]'),
        n = bodies[g.id].children.length;
      if (!n) wrap.parentNode.removeChild(wrap);
      else wrap.querySelector('.gn').textContent = n + (n === 1 ? ' card' : ' cards');
    });
    // Compare lives in the "…" menu: shown at the top only while it is open
    var cmpSec = main.querySelector('section[data-key="compare"]');
    if (cmpSec) {
      if (ST.cmpOpen) {
        cmpSec.classList.remove('collapsed');
        main.insertBefore(cmpSec, main.firstChild);
        cmpSec.style.marginBottom = '12px';
      } else cmpSec.parentNode.removeChild(cmpSec);
    }
    function persist() {
      var cur = Array.prototype.map.call(
        doc.querySelectorAll('main section[data-key], #dock section[data-key]'),
        function (s) {
          return s.getAttribute('data-key');
        }
      );
      // cards moved by Follow the round keep their own saved place
      var fol = {};
      Array.prototype.forEach.call(doc.querySelectorAll('section[data-follow]'), function (s) {
        fol[s.getAttribute('data-key')] = 1;
      });
      var q = cur.filter(function (k) {
          return !fol[k];
        }),
        ord = lay.order.map(function (k) {
          return fol[k] || cur.indexOf(k) < 0 ? k : q.shift();
        });
      lay.order = ord.concat(q).concat(
        cur.filter(function (k) {
          return ord.indexOf(k) < 0 && q.indexOf(k) < 0;
        })
      );
      lay.collapsed = Array.prototype.map.call(
        doc.querySelectorAll('main section.collapsed, #dock section.collapsed'),
        function (s) {
          return s.getAttribute('data-key');
        }
      );
      lay.dock = Array.prototype.map.call(doc.querySelectorAll('#dock section[data-key]'), function (s) {
        return s.getAttribute('data-key');
      });
      lay.gc = Array.prototype.map.call(main.querySelectorAll('.grp.gcol'), function (g2) {
        return g2.getAttribute('data-g');
      });
      saveLayout(mode, lay);
    }
    var setGroup = function (wrap, open) {
      wrap.classList.toggle('gcol', !open);
      var gh = wrap.querySelector('.gh');
      gh.setAttribute('aria-expanded', String(open));
      gh.querySelector('.gt').textContent = open ? '▾' : '▸';
    };
    Array.prototype.forEach.call(main.querySelectorAll('.gh'), function (gh) {
      var toggle = function () {
        var wrap = gh.parentNode;
        setGroup(wrap, wrap.classList.contains('gcol'));
        persist();
      };
      gh.onclick = toggle;
      gh.onkeydown = function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle();
        }
      };
    });
    Array.prototype.forEach.call(doc.querySelectorAll('#jump [data-g]'), function (b) {
      b.onclick = function () {
        var wrap = main.querySelector('.grp[data-g="' + b.getAttribute('data-g') + '"]');
        if (!wrap) return;
        if (wrap.classList.contains('gcol')) {
          setGroup(wrap, true);
          persist();
        }
        var hd = doc.querySelector('header'),
          top = wrap.getBoundingClientRect().top + (w.scrollY || 0) - (hd ? hd.offsetHeight : 0) - 6;
        try {
          w.scrollTo({ top: top, behavior: 'smooth' });
        } catch (e) {
          w.scrollTo(0, top);
        }
      };
    });
    var onSecClick = function (ev) {
      var b = ev.target.closest('button');
      if (!b) return;
      var sec = b.closest('section');
      if (!sec || !b.closest('h2.sh')) return;
      if (b.getAttribute('data-pin')) {
        persist();
        var pk = sec.getAttribute('data-key'),
          di = lay.dock.indexOf(pk);
        if (di >= 0) lay.dock.splice(di, 1);
        else if (lay.dock.length < 3) lay.dock.push(pk);
        else {
          b.title = 'The dock holds up to 3 cards: unpin one first';
          return;
        }
        saveLayout(mode, lay);
        rerender();
        return;
      }
      if (b.classList.contains('tg')) {
        var c = sec.classList.toggle('collapsed');
        b.textContent = c ? '▸' : '▾';
        b.setAttribute('aria-expanded', String(!c));
      } else if (b.getAttribute('data-mv')) {
        var dir = +b.getAttribute('data-mv'),
          sib = dir < 0 ? sec.previousElementSibling : sec.nextElementSibling;
        if (sib) {
          if (dir < 0) sec.parentNode.insertBefore(sec, sib);
          else sec.parentNode.insertBefore(sib, sec);
        }
      }
      persist();
    };
    main.onclick = onSecClick;
    if (dock) dock.onclick = onSecClick;
    // the layout code panel (opened from the … menu)
    var lcOld = doc.getElementById('lcsec');
    if (lcOld) lcOld.parentNode.removeChild(lcOld);
    if (ST.lcOpen) {
      var lcs = doc.createElement('section');
      lcs.className = 'card wide';
      lcs.id = 'lcsec';
      lcs.style.marginBottom = '12px';
      var mine = buildLayoutCode();
      lcs.innerHTML =
        '<h2>Layout code</h2><p class="sub">Your card order, which cards are collapsed or folded, and the dock, as one line of text, for both the live and the review layout. Save it somewhere, or give it to a friend. ' +
        esc(lcNote(VERSION)) +
        '</p>' +
        '<label class="sub">Your code</label><textarea id="lc-mine" class="lcta" readonly rows="3"></textarea><p><button class="ib" id="lc-copy">Copy</button></p>' +
        '<label class="sub">Use someone else\'s (or your saved) code</label><textarea id="lc-in" class="lcta" rows="3" placeholder="' +
        LC_PREFIX +
        ';v=…"></textarea>' +
        '<p><button class="ib" id="lc-apply">Apply</button> <button class="ib" id="lc-close">Close</button> <span id="lc-msg" class="sub"></span></p>';
      main.insertBefore(lcs, main.firstChild);
      var ta = lcs.querySelector('#lc-mine');
      ta.value = mine;
      var tin = lcs.querySelector('#lc-in');
      tin.value = ST.lcVal || '';
      var msg = lcs.querySelector('#lc-msg'),
        check = function () {
          ST.lcVal = tin.value;
          if (!tin.value.trim()) {
            msg.textContent = '';
            return null;
          }
          var r = parseLayoutCode(tin.value);
          msg.textContent = r.err ? r.err : lcNote(r.v);
          msg.style.color = r.err ? 'var(--crit)' : '';
          return r.err ? null : r;
        };
      tin.oninput = check;
      if (tin.value) check();
      lcs.querySelector('#lc-copy').onclick = function () {
        var b2 = this,
          done = function () {
            b2.textContent = 'Copied ✓';
            setTimeout(function () {
              b2.textContent = 'Copy';
            }, 1800);
          };
        try {
          w.navigator.clipboard.writeText(ta.value).then(done, function () {
            ta.select();
            try {
              doc.execCommand('copy');
              done();
            } catch (e1) {}
          });
        } catch (e2) {
          ta.select();
          try {
            doc.execCommand('copy');
            done();
          } catch (e3) {}
        }
      };
      lcs.querySelector('#lc-apply').onclick = function () {
        var r = check();
        if (!r) {
          if (!tin.value.trim()) msg.textContent = 'Paste a code first.';
          return;
        }
        applyLayoutCode(r);
        ST.lcVal = '';
        ST.lcOpen = false;
        rerender();
      };
      lcs.querySelector('#lc-close').onclick = function () {
        ST.lcOpen = false;
        ST.lcVal = '';
        rerender();
      };
    }
    // drag and drop by the grip (within the same group)
    var dragging = null;
    secs.forEach(function (sec) {
      var grip = sec.querySelector('.grip');
      if (!grip) return;
      grip.onmousedown = function () {
        sec.draggable = true;
      };
      grip.onmouseup = function () {
        sec.draggable = false;
      };
      sec.ondragstart = function (ev) {
        dragging = sec;
        sec.classList.add('dragging');
        try {
          ev.dataTransfer.setData('text/plain', sec.getAttribute('data-key'));
          ev.dataTransfer.effectAllowed = 'move';
        } catch (e) {}
      };
      sec.ondragend = function () {
        sec.draggable = false;
        sec.classList.remove('dragging');
        dragging = null;
        persist();
      };
      sec.ondragover = function (ev) {
        if (!dragging || dragging === sec || dragging.parentNode !== sec.parentNode) return;
        ev.preventDefault();
        var r = sec.getBoundingClientRect(),
          after = ev.clientY > r.top + r.height / 2;
        sec.parentNode.insertBefore(dragging, after ? sec.nextSibling : sec);
      };
    });
    var reset = doc.getElementById('lr');
    if (reset)
      reset.onclick = function () {
        try {
          localStorage.removeItem('xxStats.layout2.' + mode);
        } catch (e) {}
        ST.mt = {};
        rerender();
      };
    var ml = doc.getElementById('lm');
    if (ml) ml.textContent = mode === 'live' ? 'live-game layout' : 'review layout';
  }

  // Put the stats window on the right half of the screen (the game keeps the left half).
  // is the JNN-Engine window (the companion bookmark) open beside this one?
  function engineOpen() {
    try {
      var E2 = window.__jnnEngine;
      return !!(E2 && E2.win && !E2.win.closed);
    } catch (e) {
      return false;
    }
  }
  // move the window to the right half or third of the screen (Half and Third)
  function snapRight(w, parts) {
    try {
      var sc = w.screen || screen,
        aw = sc.availWidth,
        ah = sc.availHeight,
        al = sc.availLeft || 0,
        at = sc.availTop || 0,
        wd = Math.round(aw / (parts || 2));
      w.resizeTo(wd, ah);
      w.moveTo(al + aw - wd, at);
    } catch (e) {}
  }

  // Archived games: 18xx.games deletes the move history and keeps only the final result.
  function renderArchived(w, raw) {
    var names = {};
    (raw.players || []).forEach(function (p) {
      names[p.id] = p.name;
    });
    var res = Object.keys(raw.result || {})
      .map(function (k) {
        return { name: names[k] || k, score: raw.result[k] };
      })
      .sort(function (a, b) {
        return b.score - a.score;
      });
    var top = res.length ? res[0].score : 1;
    w.document.title = raw.title + ' · ' + raw.id + ' · Stats';
    w.document.documentElement.setAttribute('data-theme', themePref() || 'dark');
    w.document.body.innerHTML =
      '<header><div class="hr1"><h1>' +
      esc(raw.title) +
      ' <span style="color:var(--text-muted);font-weight:400">' +
      esc(gidTxt(raw.id)) +
      '</span></h1><span class="kv">' +
      esc(raw.description || '') +
      '</span>' +
      '<span class="grow"></span><span class="tb"><form id="gf" style="display:inline"><input id="gi" placeholder="game # or link" size="12" style="font:inherit;font-size:12px;padding:3px 6px;border:1px solid var(--border);border-radius:6px;background:var(--surface-0);color:var(--text-primary)"> <button class="ib" style="font-size:12px">Open</button></form></span></div></header>' +
      '<main><section class="card wide"><h2>Archived game: only the final result is kept</h2><p class="sub">18xx.games deletes the moves of archived games, so there is no history to replay or chart. This is the final result as the site stored it.</p>' +
      '<div class="tw"><table><thead><tr><th>#</th><th style="text-align:left">Player</th><th>Final score</th><th style="width:40%"></th></tr></thead><tbody>' +
      res
        .map(function (r, i) {
          return (
            '<tr><td>' +
            (i + 1) +
            '</td><td style="text-align:left">' +
            esc(r.name) +
            '</td><td><b>' +
            esc(r.score) +
            '</b></td><td><div class="bar"><i style="width:' +
            ((r.score / top) * 100).toFixed(1) +
            '%;background:var(--accent)"></i></div></td></tr>'
          );
        })
        .join('') +
      '</tbody></table></div></section></main>';
    w.document.getElementById('gf').onsubmit = function (ev) {
      ev.preventDefault();
      var mm = String(w.document.getElementById('gi').value).match(/(\d{3,})/);
      if (mm) {
        ST.gameId = mm[1];
        refresh(true);
      }
    };
  }

  // ---------- JNN-API 1 (read only) -----------------------------------------------------------
  // Everything another tool needs to show a game the way 18xx-JNNstats does, without a second copy of
  // the code. Nothing here makes a move or sends data anywhere.
  function makeApi() {
    return {
      apiVersion: API_VERSION,
      version: VERSION,
      repo: REPO_URL,
      // loading and replaying a game with the site's own rules engine
      fetchGameText: gameText, // (id) -> Promise<text>; names anonymised in privacy mode
      ensureTitle: ensureTitle, // (title) -> Promise; loads the title's rules code if needed
      loadGame: loadGame, // (text) -> engine game
      applyActions: applyActions, // (game, actions) -> true, or false when a full reload is needed
      effectiveActions: effectiveActions, // (raw) -> actions after undo/redo
      extract: extract, // (game, raw) -> the data model every card is drawn from
      // explanations and analyses
      whyLine: whyLine, // (d, logLine) -> plain-words explanation or null
      routeWhy: routeWhy, // (d, stops, revenue, train) -> html
      explainSquare: explainSquare, // (d, row, col) -> html
      glossary: glossary, // (d) -> terms
      nextBuyEffects: nextBuyEffects, // (d) -> what the next train purchase changes
      dumpRisks: dumpRisks, // (d) -> presidencies that can be passed by selling
      teachMoments: teachMoments, // (d) -> key decisions of the game
      decisionScores: decisionScores,
      styleVectors: styleVectors,
      whatIf: sbRun, // (raw, effectiveActions, index, change) -> Promise<result>; runs on a copy
      // drawing
      css: function () {
        return CSS;
      },
      palette: playerPal, // (dark) -> player colours
      render: render, // (window, d) -> draws the full 18xx-JNNstats dashboard into a window
      // 1.1: building blocks for other windows
      boardSvg: boardSvg, // (d, hx|null, paths, maxWidth, heat?, tint?) -> svg html of the board
      routePaths: rtPaths, // (d, routeRound, corp|'*', positions) -> route lines for boardSvg
      hexPositions: hexPos, // (d, unit) -> hex centres on the board
      marketHtml: gridBody, // (d, dark, me, roundIndex, money) -> html of the stock market grid
      roundBanner: roundBanner, // (d, me) -> html: what kind of round it is (Learning mode)
      yourTurnHtml: yourTurnCard, // (d, me, money) -> html: what the rules allow now (Learning mode)
      // 1.3: the live cards, for a phone screen where the 18xx-JNNstats window does not fit beside
      sinceHtml: sinceHtml, // (d, me) -> html: since your last turn (or the latest moves), newest first
      watchOutsHtml: watchOuts, // (d, me, money) -> html: things easy to miss right now, yours first
      threatHtml: threatRadar, // (d, me, money) -> html: what the others can do next (train, rust, presidencies)
      srHelperHtml: srHelperHtml, // (d, me, money) -> html: stock round helper, one company per row
      endClockHtml: endClockHtml, // (d) -> html: how close the game is to ending
      isDark: isDark,
      esc: esc,
      setDark: function (v) {
        ST.dark = !!v;
      }, // setDark: theme for colour swatches in library mode
      shareImage: shareImage,
      // settings shared with 18xx-JNNstats (stored in the browser)
      privacyOn: privacyOn,
      learnLevel: learnLevel,
      myName: myName,
      setMyName: function (v) {
        lsSet('xxStats.me', privacyOn() && ST.aliasRev && ST.aliasRev[v] ? ST.aliasRev[v] : String(v || ''));
      } // (1.2) store "I am"; a privacy alias is stored as the real name
    };
  }
  var ST; // the state of this copy: private in library mode, shared through window.__xxStats otherwise
  if (LIBRARY) {
    // Library mode: a private state object, so an 18xx-JNNstats window running on the same page is not touched
    ST = { token: 'lib-' + Date.now(), version: VERSION, origin: window.location.origin, library: true };
    window.JNNStats = makeApi();
    try {
      window.dispatchEvent(new CustomEvent('jnnstats:ready', { detail: window.JNNStats }));
    } catch (eEv) {}
    return;
  }

  // ---------- Window + update loop ------------------------------------------------------------
  // A second click on the bookmark (or a newer version of this script) replaces the running one.
  var OLD = window.__xxStats;
  if (OLD) {
    try {
      clearInterval(OLD.timer);
      clearInterval(OLD.bTimer);
    } catch (e) {}
    try {
      if (OLD.unsub) OLD.unsub();
    } catch (e) {}
  }
  ST = window.__xxStats = {
    token: Date.now() + '-' + Math.random(),
    win: OLD && OLD.win,
    version: VERSION,
    origin: window.location.origin
  };
  ST.api = {
    extract: extract,
    loadGame: loadGame,
    applyActions: applyActions,
    ensureTitle: ensureTitle,
    render: render,
    shareImage: shareImage
  };
  window.JNNStats = makeApi();

  // Runs inside the stats window itself, so it keeps working when the game page is reloaded or
  // closed: it then shows that updates have stopped instead of silently showing old numbers.
  var WATCHDOG =
    'if(!window.__xxWd)window.__xxWd=setInterval(function(){var ok=false;try{var o=window.opener||(window.parent!==window?window.parent:null);ok=!!o&&!o.closed&&!!o.__xxStats&&o.__xxStats.token===window.__xxToken&&!!o.__xxStats.timer;}catch(e){}' +
    'var b=document.getElementById("xx-paused");if(!ok&&!b&&document.body){b=document.createElement("div");b.id="xx-paused";b.textContent="\\u26a0 Updates paused: the game page was reloaded or closed. Go back to the game on 18xx.games and click the 18xx-JNNstats bookmark again.";document.body.appendChild(b);if(document.title.indexOf("\\u23f8")!==0)document.title="\\u23f8 paused \\u00b7 "+document.title;}else if(ok&&b){b.parentNode.removeChild(b);document.title=document.title.replace(/^\\u23f8 paused \\u00b7 /,"");}},2000);';

  // the window this script draws in: the one the bookmark opened, else a new one
  function openWin() {
    // The bookmark opens the window itself (window.__xxStatsTarget), during the click, so pop-up
    // blockers allow it; this script arrives a moment later from GitHub via jsDelivr.
    var w = window.__xxStatsTarget,
      fresh = true;
    window.__xxStatsTarget = null;
    if (!w || w.closed) {
      if (ST.win && !ST.win.closed) {
        w = ST.win;
        fresh = false;
      } else w = window.open('', 'xx-stats', 'width=1280,height=900');
    }
    if (!w) {
      alert('18xx-JNNstats: the popup was blocked. Allow popups for 18xx.games and click the bookmark again.');
      return null;
    }
    w.document.open();
    w.document.write(
      '<!doctype html><html><head><meta charset="utf-8"><title>18xx-JNNstats v' +
        VERSION +
        '</title><style>' +
        CSS +
        '</style><style id="xxn">' +
        NARROW +
        '</style></head><body><p style="padding:20px">Loading game…</p><script>' +
        WATCHDOG +
        '<\/script></body></html>'
    );
    w.document.close();
    w.__xxToken = ST.token;
    if (fresh) {
      var bnd = loadBounds();
      if (bnd) applyBounds(w, bnd);
      else snapRight(w);
    }
    ST.win = w;
    // remember where you put the window
    try {
      clearInterval(ST.bTimer);
    } catch (e) {}
    var lastB = '';
    ST.bTimer = setInterval(function () {
      try {
        if (!ST.win || ST.win.closed) {
          clearInterval(ST.bTimer);
          return;
        }
        var ww = ST.win,
          bb = { x: ww.screenX, y: ww.screenY, w: ww.outerWidth, h: ww.outerHeight },
          key = JSON.stringify(bb);
        if (key !== lastB && bb.w > 300 && bb.h > 300) {
          lastB = key;
          lsSet('xxStats.bounds', key);
        }
        // JNN-Engine opened or closed: redraw, so the choices are shown in one window only
        var eo = engineOpen();
        if (ST.eo !== undefined && eo !== ST.eo) rerender();
        ST.eo = eo;
      } catch (e) {}
    }, 2500);
    return w;
  }

  // refresh: the id of a game's last move
  function lastId(raw) {
    var a = raw.actions;
    return a.length ? a[a.length - 1].id : 0;
  }
  // redraw from the game already loaded (a setting changed, nothing new from the server)
  function rerender() {
    var gm = ST.game,
      w = ST.win;
    if (!gm || !w || w.closed) return;
    var fin = gm.raw.status === 'finished';
    ST.statusText = fin
      ? 'finished game'
      : ST.unsub
        ? 'live: updates as moves are made'
        : 'checks every ' + REFRESH_MS / 1000 + ' s';
    var d;
    if (ST.tt && ST.tt.game) {
      d = extract(ST.tt.game.g, ST.tt.game.raw);
      d.tt = { idx: ST.tt.idx, label: ST.tt.label };
    } else {
      d = extract(gm.g, gm.raw);
      ST.rounds = d.gameLog
        ? d.gameLog.rounds.map(function (r, i) {
            return { label: r.label, cut: d.gameLog.cuts[i] };
          })
        : [];
    }
    window.__xxLast = d;
    render(w, d);
  }
  // History mode: replay the game up to the end of a chosen round and draw every tile from that state
  function ttGo(idx) {
    var gm = ST.game;
    if (!gm || !ST.rounds || ST.rounds.length < 2) return;
    var last = ST.rounds.length - 1;
    idx = Math.max(0, Math.min(idx, last));
    if (idx >= last) {
      ttExit();
      return;
    }
    var key = gm.id + ':' + idx;
    if (!ST.ttCache || ST.ttCacheGame !== gm.id) {
      ST.ttCache = {};
      ST.ttCacheGame = gm.id;
    }
    var apply = function (tg) {
      ST.ttOpen = true;
      ST.tt = { idx: idx, label: ST.rounds[idx].label, game: tg };
      rerender();
    };
    if (ST.ttCache[key]) {
      apply(ST.ttCache[key]);
      return;
    }
    setTimeout(function () {
      try {
        var cut = ST.rounds[idx].cut,
          j = {};
        Object.keys(gm.raw).forEach(function (k) {
          j[k] = gm.raw[k];
        });
        j.actions = gm.raw.actions.filter(function (a) {
          return a.id <= cut;
        });
        j.status = 'active';
        var tg = { g: loadGame(JSON.stringify(j)), raw: j };
        var ks = Object.keys(ST.ttCache);
        if (ks.length >= 12) delete ST.ttCache[ks[0]];
        ST.ttCache[key] = tg;
        apply(tg);
      } catch (e) {
        ST.tt = null;
        showError(e);
      }
    }, 30);
  }
  // leave History and go back to the current position
  function ttExit() {
    ST.tt = null;
    ST.ttOpen = false;
    refresh(true);
  }
  // show an error in the window instead of the cards
  function showError(e) {
    console.error('18xx-JNNstats', e);
    try {
      ST.win.document.body.innerHTML =
        '<div class="err"><b>Could not build stats.</b><br>' + esc((e && e.message) || e) + '</div>';
    } catch (_) {}
  }
  // load a game from scratch: its rules, the replay, the data model, then draw
  function fullLoad(text, raw) {
    return ensureTitle(raw.title).then(function () {
      var g = loadGame(text),
        id = String(raw.id);
      if (!ST.game || ST.game.id !== id) ST.verify = null;
      ST.game = { id: id, g: g, raw: raw };
      ST.autoMe = detectMe(
        (raw.players || []).map(function (p) {
          return p.name;
        })
      );
      ST.fullLoads = (ST.fullLoads || 0) + 1;
      rerender();
    });
  }
  // Apply new moves to the game in memory. At the end of every round, replay the whole game
  // from scratch in the background and compare, as a check on the incremental numbers.
  function advance(newActions, rawNew) {
    var gm = ST.game,
      before = gm.g.__xxSnaps.length;
    if (!applyActions(gm.g, newActions)) return false;
    if (rawNew) gm.raw = rawNew;
    else Array.prototype.push.apply(gm.raw.actions, newActions);
    ST.increments = (ST.increments || 0) + 1;
    rerender();
    var sn = gm.g.__xxSnaps;
    if (sn.length > before) {
      var lab = sn[sn.length - 1].label;
      setTimeout(function () {
        verify(lab);
      }, 300);
    }
    return true;
  }
  // a short summary of the game state, to check that a step-by-step update gives the same result as a full replay
  function fingerprint(g) {
    return JSON.stringify([
      g.$players().map(function (p) {
        return [s(p.$name()), num(p.$cash()), num(call(g, 'player_value', p))];
      }),
      g.$corporations().map(function (c) {
        var sp = call(c, 'share_price');
        return [
          s(c.$name()),
          num(call(c, 'cash')),
          sp ? num(call(sp, 'price')) : null,
          (call(c, 'trains') || []).length
        ];
      }),
      num(g.$bank().$cash())
    ]);
  }
  // now and then, replay the whole game and compare with the step-by-step copy; reload if they differ
  function verify(label) {
    var gm = ST.game;
    if (!gm) return Promise.resolve();
    return gameText(gm.id)
      .then(function (text) {
        var raw = JSON.parse(text);
        if (!raw.actions || ST.game !== gm) return;
        var same = raw.actions.length === gm.raw.actions.length && lastId(raw) === lastId(gm.raw);
        var before = same ? fingerprint(gm.g) : null;
        var g2 = loadGame(text);
        var ok = !same || fingerprint(g2) === before;
        ST.game = { id: gm.id, g: g2, raw: raw };
        ST.verify = { ok: ok, at: label, checked: same };
        ST.verifies = (ST.verifies || 0) + 1;
        rerender();
      })
      .catch(function (e) {
        console.error('18xx-JNNstats verify', e);
      });
  }

  // Live push: 18xx.games already has a message channel per game; listen on it too.
  function subscribe(id) {
    var MB = window.MessageBus;
    if (!MB || !MB.subscribe) return;
    if (
      ST.subId === id &&
      ST.subFn &&
      (MB.callbacks || []).some(function (c) {
        return c.func === ST.subFn;
      })
    )
      return;
    if (ST.unsub) ST.unsub();
    try {
      var ch = '/game/' + id,
        last = -1;
      (MB.callbacks || []).forEach(function (c) {
        if (c.channel === ch && c.last_id != null) last = c.last_id;
      });
      var fn = function (msg) {
        onBus(msg);
      };
      MB.subscribe(ch, fn, last);
      ST.subFn = fn;
      ST.subId = id;
      ST.unsub = function () {
        try {
          MB.unsubscribe(ch, fn);
        } catch (e) {}
        ST.unsub = null;
        ST.subFn = null;
      };
    } catch (e) {
      ST.unsub = null;
    }
  }
  // a live update from the site's message channel: refresh at once
  function onBus(msg) {
    ST.busMsgs = (ST.busMsgs || 0) + 1;
    try {
      var gm = ST.game;
      if (
        gm &&
        !ST.busy &&
        msg &&
        msg.type &&
        msg.type !== 'undo' &&
        msg.type !== 'redo' &&
        msg.id === lastId(gm.raw) + 1 &&
        String(gameId()) === gm.id
      ) {
        var a = {};
        Object.keys(msg).forEach(function (k) {
          if (k.charAt(0) !== '_') a[k] = msg[k];
        });
        if (!advance([a], null)) refresh(true);
        return;
      }
    } catch (e) {}
    refresh(false);
  }

  // fetch the game when it changed and update the window (the live loop)
  function refresh(force) {
    var w = ST.win;
    if (!w || w.closed) {
      clearInterval(ST.timer);
      ST.timer = null;
      if (ST.unsub) ST.unsub();
      return Promise.resolve();
    }
    if (ST.tt) {
      if (!force) return Promise.resolve();
      ST.tt = null;
      ST.ttOpen = false;
    }
    if (ST.busy) {
      ST.pending = true;
      ST.pendingForce = ST.pendingForce || !!force;
      return ST.busy;
    }
    var id = String(gameId());
    subscribe(id);
    // privacy names (Player 1, 2…) start again for each game shown in the window
    if (ST.aliasGame !== id) {
      ST.alias = {};
      ST.aliasRev = {};
      ST.aliasGame = id;
    }
    ST.busy = gameText(id)
      .then(function (text) {
        var raw = JSON.parse(text);
        if (!raw.actions) throw new Error('Game ' + id + ' not found (' + (raw.error || 'no data') + ')');
        if (!raw.actions.length && (raw.status === 'archived' || (raw.result && Object.keys(raw.result).length))) {
          ST.game = null;
          renderArchived(w, raw);
          return;
        }
        var gm = ST.game;
        if (!force && gm && gm.id === id) {
          var n0 = gm.raw.actions.length,
            n1 = raw.actions.length;
          if (n1 === n0 && lastId(raw) === lastId(gm.raw)) {
            if (raw.status !== gm.raw.status) {
              gm.raw.status = raw.status;
              gm.raw.result = raw.result;
              rerender();
            }
            return;
          }
          if (n1 > n0 && n0 > 0 && raw.actions[n0 - 1].id === lastId(gm.raw) && advance(raw.actions.slice(n0), raw))
            return;
        }
        return fullLoad(text, raw);
      })
      .catch(showError)
      .then(function () {
        ST.busy = null;
        if (ST.pending) {
          var f = ST.pendingForce;
          ST.pending = false;
          ST.pendingForce = false;
          return refresh(f);
        }
      });
    return ST.busy;
  }

  if (!pageGameId() || typeof Opal === 'undefined' || !Opal.Engine) {
    alert('18xx-JNNstats: open a game on 18xx.games first, then click the bookmark.');
    return;
  }
  if (!openWin()) return;
  try {
    ST.win.focus();
  } catch (e) {}
  // A shared view link carries only the card order and which cards are collapsed
  try {
    var xm = /[#&]xxv=([^&]+)/.exec(location.hash);
    if (xm) {
      var sv = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(xm[1])))));
      var okKeys = function (a) {
        return (
          Array.isArray(a) &&
          a.length < 80 &&
          a.every(function (k) {
            return typeof k === 'string' && /^[a-z0-9-]{1,60}$/.test(k);
          })
        );
      };
      ['l', 'r'].forEach(function (k) {
        var v = sv[k];
        if (v && okKeys(v.o) && okKeys(v.c))
          saveLayout(k === 'l' ? 'live' : 'review', { order: v.o, collapsed: v.c, m11: 1 });
      });
    }
  } catch (e11) {}
  ST.gameId = null;
  ST.ticks = 0;
  refresh(true);
  checkLatest();
  // Backup check: every 10 s without the push channel, every 30 s with it; finished games are left alone.
  ST.timer = setInterval(function () {
    ST.ticks++;
    checkLatest();
    if (ST.game && ST.game.raw.status === 'finished') return;
    if (ST.unsub && ST.ticks % 3) return;
    refresh(false);
  }, REFRESH_MS);
})();
