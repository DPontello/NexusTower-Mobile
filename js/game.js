/* =====================================================================
   MergeGuardians-JS — Fase 2
   ---------------------------------------------------------------------
   Fase 1: Game Loop (requestAnimationFrame + timestep fixo), Canvas 9:16,
           Grid de Fusão e Drag & Drop.
   Fase 2: Inimigos (pathfinding por waypoints), Sistema de Ondas e
           Combate (torres disparam, vida da base, derrota e reinício).

   Arquitetura (ver CLAUDE.md §3):
     · MVC simples + Event-Driven, TUDO dentro de um único IIFE.
     · Nada é exposto em `window` — o estado crítico (pontuação, torres)
       vive em closures privadas e não pode ser manipulado pela consola.
     · Input centralizado (Pointer Events) → fácil de portar p/ Capacitor.
   ===================================================================== */
(() => {
  'use strict';

  /* =============================================================
     0. REFERÊNCIAS DE DOM E CONFIGURAÇÃO (imutável)
     ============================================================= */
  const canvas = document.getElementById('game-canvas');
  const ctx = canvas.getContext('2d');

  const CONFIG = Object.freeze({
    // Resolução virtual — todo o desenho usa estas coordenadas (9:16)
    VIRTUAL_W: 540,
    VIRTUAL_H: 960,

    // Loop de lógica com timestep fixo (independente do refresh do ecrã)
    LOGIC_HZ: 60,
    MAX_FRAME_MS: 250, // trava anti "espiral da morte" ao voltar de outra aba

    GRID: Object.freeze({ COLS: 4, ROWS: 3, CELL: 108, GAP: 14, TOP: 508 }),
    MAX_LEVEL: 7,
    SPAWN_LEVEL2_CHANCE: 0.2, // 20% das novas torres nascem nível 2

    // Trilha de invasão (waypoints em px virtuais) — começa fora do ecrã à
    // direita e termina na porta da base. Partilhada pela lógica E pelo desenho.
    PATH: Object.freeze([
      Object.freeze([580, 190]),
      Object.freeze([90, 190]),
      Object.freeze([90, 300]),
      Object.freeze([434, 300]),
    ]),

    // Tipos de inimigos (hpMult multiplica a vida base da onda)
    ENEMY_TYPES: Object.freeze({
      normal: Object.freeze({ radius: 17, speed: 55, hpMult: 1, dmg: 1, score: 6, color: '#b56b6b' }),
      fast: Object.freeze({ radius: 13, speed: 96, hpMult: 0.55, dmg: 1, score: 8, color: '#6ba3ab' }),
      tank: Object.freeze({ radius: 24, speed: 32, hpMult: 6, dmg: 2, score: 30, color: '#8f5361' }),
    }),

    // Sistema de ondas — dificuldade cresce geometricamente
    WAVE: Object.freeze({
      FIRST_DELAY: 2.5, // segundos até à onda 1
      INTERMISSION: 4, // pausa entre ondas
      BASE_COUNT: 5, // inimigos na onda 1
      COUNT_GROWTH: 2, // inimigos extra por onda
      MAX_COUNT: 26,
      SPAWN_GAP: 0.9, // segundos entre inimigos da mesma onda
      HP_BASE: 16, // vida do inimigo "normal" na onda 1
      HP_GROWTH: 1.25, // multiplicador de vida por onda
      FAST_FROM_WAVE: 3, // inimigos rápidos a partir desta onda
      FAST_CHANCE: 0.25,
      TANK_EVERY: 5, // ondas múltiplas de 5 terminam com um tanque
      CLEAR_BONUS: 15, // pontos × nº da onda ao concluir
    }),

    // Combate (estilo merge defense: todas as torres alcançam a trilha;
    // fundir compensa — o dano por nível cresce mais do que 2× por fusão)
    COMBAT: Object.freeze({
      DAMAGE_BY_LEVEL: Object.freeze([6, 14, 32, 74, 170, 390, 900]),
      FIRE_RATE: 1.1, // disparos por segundo (igual em todos os níveis)
      PROJECTILE_SPEED: 560, // px virtuais/s
    }),

    BASE_HP: 10, // vida da base — inimigos que escapam causam o seu `dmg`

    // Paleta "Casual Premium": vibrante mas desaturada (CLAUDE.md §4)
    LEVEL_COLORS: Object.freeze([
      '#7d97b8', // 1 · azul aço
      '#7fae9b', // 2 · verde sálvia
      '#c9a86a', // 3 · areia dourada
      '#b98a77', // 4 · terracota
      '#a08ac0', // 5 · lavanda
      '#c97f8e', // 6 · rosa antigo
      '#e0c168', // 7 · champanhe (topo)
    ]),
  });

  // Geometria derivada do grid (calculada uma única vez)
  const GRID_W =
    CONFIG.GRID.COLS * CONFIG.GRID.CELL + (CONFIG.GRID.COLS - 1) * CONFIG.GRID.GAP;
  const GRID_H =
    CONFIG.GRID.ROWS * CONFIG.GRID.CELL + (CONFIG.GRID.ROWS - 1) * CONFIG.GRID.GAP;
  const GRID_LEFT = (CONFIG.VIRTUAL_W - GRID_W) / 2;

  // Botão "+ NOVA TORRE" (desenhado no canvas, região de toque em coords virtuais)
  const BUTTON = Object.freeze({ x: 150, y: 880, w: 240, h: 60 });

  /* =============================================================
     1. EVENT BUS — desacopla Model / Controller / View
     ============================================================= */
  const EventBus = (() => {
    const listeners = new Map();
    return Object.freeze({
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
      },
      emit(event, payload) {
        const fns = listeners.get(event);
        if (fns) fns.forEach((fn) => fn(payload));
      },
    });
  })();

  /* =============================================================
     2. UTILITÁRIOS
     ============================================================= */
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

  /** Clareia (amt > 0) ou escurece (amt < 0) uma cor hex. */
  function shade(hex, amt) {
    const n = parseInt(hex.slice(1), 16);
    const r = clamp((n >> 16) + amt, 0, 255);
    const g = clamp(((n >> 8) & 0xff) + amt, 0, 255);
    const b = clamp((n & 0xff) + amt, 0, 255);
    return `rgb(${r},${g},${b})`;
  }

  /** Traça um retângulo arredondado (fallback manual — compatível com todos os browsers). */
  function rr(x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  const pointInRect = (p, rect) =>
    p.x >= rect.x && p.x <= rect.x + rect.w && p.y >= rect.y && p.y <= rect.y + rect.h;

  /** Centro (em px virtuais) de uma célula do grid. */
  function cellCenter(col, row) {
    const { CELL, GAP, TOP } = CONFIG.GRID;
    return {
      x: GRID_LEFT + col * (CELL + GAP) + CELL / 2,
      y: TOP + row * (CELL + GAP) + CELL / 2,
    };
  }

  /**
   * Célula sob o ponto (x, y), ou null se fora do grid.
   * Tolerante: o GAP à direita/abaixo de cada célula conta como a própria
   * célula — largar peças fica mais fácil no ecrã tátil.
   */
  function cellAt(x, y) {
    const { COLS, ROWS, CELL, GAP, TOP } = CONFIG.GRID;
    const relX = x - GRID_LEFT;
    const relY = y - TOP;
    if (relX < 0 || relY < 0) return null;
    const col = Math.floor(relX / (CELL + GAP));
    const row = Math.floor(relY / (CELL + GAP));
    if (col >= COLS || row >= ROWS) return null;
    return { col, row };
  }

  /**
   * Geometria da trilha de invasão: comprimentos pré-calculados uma única vez
   * para "pathfinding" simples — os inimigos seguem a polilinha por distância.
   */
  const Path = (() => {
    const pts = CONFIG.PATH;
    const segs = [];
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const dx = pts[i + 1][0] - pts[i][0];
      const dy = pts[i + 1][1] - pts[i][1];
      const len = Math.hypot(dx, dy);
      segs.push({ x: pts[i][0], y: pts[i][1], ux: dx / len, uy: dy / len, len });
      total += len;
    }
    return Object.freeze({
      length: total,
      /** Ponto e direção unitária à distância `dist` do início da trilha. */
      at(dist) {
        let d = clamp(dist, 0, total);
        for (const s of segs) {
          if (d <= s.len) return { x: s.x + s.ux * d, y: s.y + s.uy * d, ux: s.ux, uy: s.uy };
          d -= s.len;
        }
        const s = segs[segs.length - 1];
        return { x: s.x + s.ux * s.len, y: s.y + s.uy * s.len, ux: s.ux, uy: s.uy };
      },
    });
  })();

  /* =============================================================
     3. MODEL — estado do jogo em closure privada
        (inacessível a partir da consola do navegador)
     ============================================================= */
  const GameState = (() => {
    let score = 0;
    let nextId = 1;
    let wave = 0; // última onda iniciada (0 = ainda antes da primeira)
    let baseHp = CONFIG.BASE_HP;
    const towers = []; // { id, level, col, row, rx, ry, popT, shakeT, bobPhase, ct, fireT }
    const enemies = []; // { id, type, hp, maxHp, speed, radius, dmg, score, dist, x, y, ux, uy, hitT, walkPhase, dead }
    const projectiles = []; // { id, x, y, target, speed, damage, color }

    return Object.freeze({
      get score() {
        return score;
      },

      addScore(points) {
        if (!Number.isFinite(points) || points <= 0) return; // rejeita valores inválidos
        score += Math.floor(points);
        EventBus.emit('score:changed', score);
      },

      getTowers() {
        return towers;
      },

      towerAt(col, row) {
        return towers.find((t) => t.col === col && t.row === row) || null;
      },

      addTower(level, col, row) {
        const c = cellCenter(col, row);
        const tower = {
          id: nextId++,
          level,
          col,
          row,
          rx: c.x, // posição de RENDER (anima por interpolação até à célula)
          ry: c.y,
          popT: 1, // animação de "pop" ao nascer / fundir
          shakeT: 0, // animação de "abanar" em ação inválida
          bobPhase: Math.random() * Math.PI * 2, // flutuação idle dessincronizada
          ct: Math.random() * 0.5, // cooldown de disparo (dessincronizado à nascença)
          fireT: 0, // animação de recuo/clarão ao disparar
        };
        towers.push(tower);
        return tower;
      },

      removeTower(tower) {
        const i = towers.indexOf(tower);
        if (i !== -1) towers.splice(i, 1);
      },

      emptyCells() {
        const cells = [];
        for (let row = 0; row < CONFIG.GRID.ROWS; row++) {
          for (let col = 0; col < CONFIG.GRID.COLS; col++) {
            if (!this.towerAt(col, row)) cells.push({ col, row });
          }
        }
        return cells;
      },

      /* ---- Ondas ---- */
      get wave() {
        return wave;
      },

      setWave(n) {
        wave = n;
      },

      /* ---- Inimigos ---- */
      getEnemies() {
        return enemies;
      },

      addEnemy(type, stats) {
        const start = Path.at(0);
        const enemy = {
          id: nextId++,
          type,
          hp: stats.hp,
          maxHp: stats.hp,
          speed: stats.speed,
          radius: stats.radius,
          dmg: stats.dmg, // dano à base se escapar
          score: stats.score, // pontos ao ser abatido
          dist: 0, // distância já percorrida ao longo da trilha
          x: start.x,
          y: start.y,
          ux: start.ux, // direção de marcha (para os olhos e projéteis)
          uy: start.uy,
          hitT: 0, // flash ao levar dano
          walkPhase: Math.random() * Math.PI * 2, // passinho dessincronizado
          dead: false, // projéteis em voo ignoram alvos já removidos
        };
        enemies.push(enemy);
        return enemy;
      },

      removeEnemy(enemy) {
        enemy.dead = true;
        const i = enemies.indexOf(enemy);
        if (i !== -1) enemies.splice(i, 1);
      },

      /* ---- Base ---- */
      get baseHp() {
        return baseHp;
      },

      damageBase(dmg) {
        if (!Number.isFinite(dmg) || dmg <= 0 || baseHp <= 0) return; // rejeita valores inválidos
        baseHp = Math.max(0, baseHp - Math.floor(dmg));
        EventBus.emit('base:damaged', baseHp);
      },

      /** Reinício completo — limpa coleções e repõe os valores de arranque. */
      reset() {
        score = 0;
        wave = 0;
        baseHp = CONFIG.BASE_HP;
        towers.length = 0;
        for (const e of enemies) e.dead = true; // invalida alvos de projéteis
        enemies.length = 0;
        projectiles.length = 0;
        EventBus.emit('score:changed', score);
      },

      /* ---- Projéteis ---- */
      getProjectiles() {
        return projectiles;
      },

      addProjectile(x, y, target, damage, color) {
        const p = { id: nextId++, x, y, target, damage, color, speed: CONFIG.COMBAT.PROJECTILE_SPEED };
        projectiles.push(p);
        return p;
      },

      removeProjectile(p) {
        const i = projectiles.indexOf(p);
        if (i !== -1) projectiles.splice(i, 1);
      },
    });
  })();

  /* =============================================================
     4. GANCHOS DE MONETIZAÇÃO (CLAUDE.md §5) — stubs para a Fase 3
     ============================================================= */
  const Monetization = Object.freeze({
    flags: Object.freeze({
      rewardedAdsEnabled: false, // Fase 3: anúncios premiados (dobrar moedas, reviver…)
      iapEnabled: false, // Fase 3: loja de gemas in-app
    }),
    /** Ponto único de entrada para pedir um anúncio premiado (SDK via Capacitor). */
    requestRewardedAd(placement) {
      EventBus.emit('monetization:ad-requested', { placement });
      // Enquanto rewardedAdsEnabled === false, nunca recompensa.
    },
  });
  void Monetization; // referenciado nas próximas fases

  /* =============================================================
     5. CONTROLLER — regras do jogo + estado do arrasto
     ============================================================= */
  const GameController = (() => {
    // drag = { tower, dx, dy, hover } · dx/dy preservam o ponto de "agarre"
    let drag = null;
    let buttonPressT = 0;

    /* ---- Modo de jogo ---- */
    let mode = 'playing'; // 'playing' | 'gameover'
    let gameOverT = 0; // segundos desde a derrota (evita reinício acidental)

    /* ---- Estado das ondas ---- */
    let waveState = 'intermission'; // 'intermission' | 'active'
    let waveTimer = CONFIG.WAVE.FIRST_DELAY;
    let spawnQueue = []; // tipos de inimigo ainda por lançar na onda atual
    let spawnTimer = 0;

    /** Composição da onda `n`: mais inimigos, mais vida, tipos novos. */
    function buildWave(n) {
      const W = CONFIG.WAVE;
      const count = Math.min(W.BASE_COUNT + W.COUNT_GROWTH * (n - 1), W.MAX_COUNT);
      const queue = [];
      for (let i = 0; i < count; i++) {
        const fast = n >= W.FAST_FROM_WAVE && Math.random() < W.FAST_CHANCE;
        queue.push(fast ? 'fast' : 'normal');
      }
      if (n % W.TANK_EVERY === 0) queue.push('tank'); // mini-chefe no fim
      return queue;
    }

    function spawnEnemy(type) {
      const W = CONFIG.WAVE;
      const base = CONFIG.ENEMY_TYPES[type];
      const waveHp = W.HP_BASE * Math.pow(W.HP_GROWTH, GameState.wave - 1);
      const enemy = GameState.addEnemy(type, {
        hp: Math.max(1, Math.round(waveHp * base.hpMult)),
        speed: base.speed,
        radius: base.radius,
        dmg: base.dmg,
        score: base.score + GameState.wave, // inimigos tardios valem mais
      });
      EventBus.emit('enemy:spawned', enemy);
    }

    function updateWave(dt) {
      const W = CONFIG.WAVE;
      if (waveState === 'intermission') {
        waveTimer -= dt;
        if (waveTimer <= 0) {
          GameState.setWave(GameState.wave + 1);
          spawnQueue = buildWave(GameState.wave);
          spawnTimer = 0;
          waveState = 'active';
          EventBus.emit('wave:started', GameState.wave);
        }
        return;
      }
      // Onda ativa: lança a fila aos poucos…
      if (spawnQueue.length > 0) {
        spawnTimer -= dt;
        if (spawnTimer <= 0) {
          spawnEnemy(spawnQueue.shift());
          spawnTimer = W.SPAWN_GAP;
        }
      } else if (GameState.getEnemies().length === 0) {
        // …e conclui quando o tabuleiro fica limpo
        const bonus = GameState.wave * W.CLEAR_BONUS;
        GameState.addScore(bonus);
        EventBus.emit('wave:cleared', { wave: GameState.wave, bonus });
        waveState = 'intermission';
        waveTimer = W.INTERMISSION;
      }
    }

    function updateEnemies(dt) {
      const enemies = GameState.getEnemies();
      for (let i = enemies.length - 1; i >= 0; i--) {
        const e = enemies[i];
        e.dist += e.speed * dt;
        if (e.dist >= Path.length) {
          // Chegou à porta da base: causa dano e sai de jogo
          GameState.removeEnemy(e);
          GameState.damageBase(e.dmg);
          EventBus.emit('enemy:leaked', e);
          if (GameState.baseHp <= 0) {
            gameOver();
            return;
          }
          continue;
        }
        const p = Path.at(e.dist);
        e.x = p.x;
        e.y = p.y;
        e.ux = p.ux;
        e.uy = p.uy;
        if (e.hitT > 0) e.hitT = Math.max(0, e.hitT - dt * 6);
      }
    }

    /* ---- Derrota e novo jogo ---- */

    function gameOver() {
      mode = 'gameover';
      gameOverT = 0;
      drag = null;
      // Gancho da Fase 3 (CLAUDE.md §5): aqui entrará a oferta de reviver a
      // base via anúncio premiado — Monetization.requestRewardedAd('revive').
      EventBus.emit('game:over', { score: GameState.score, wave: GameState.wave });
    }

    /** Prepara um jogo novo — o arranque e o reinício usam o mesmo caminho. */
    function newGame() {
      GameState.reset();
      waveState = 'intermission';
      waveTimer = CONFIG.WAVE.FIRST_DELAY;
      spawnQueue = [];
      spawnTimer = 0;
      mode = 'playing';
      gameOverT = 0;
      drag = null;
      // Tabuleiro inicial com fusões possíveis logo à partida
      GameState.addTower(1, 0, 2);
      GameState.addTower(1, 1, 2);
      GameState.addTower(2, 3, 2);
      GameState.addTower(2, 3, 1);
      GameState.addTower(1, 1, 0);
      EventBus.emit('game:new');
    }

    /* ---- Combate ---- */

    /** Alvo prioritário: o inimigo mais avançado na trilha ("first"). */
    function firstEnemy() {
      const enemies = GameState.getEnemies();
      let best = null;
      for (const e of enemies) if (!best || e.dist > best.dist) best = e;
      return best;
    }

    function updateTowersCombat(dt) {
      const C = CONFIG.COMBAT;
      for (const t of GameState.getTowers()) {
        if (t.fireT > 0) t.fireT = Math.max(0, t.fireT - dt * 6);
        t.ct -= dt;
        if (t.ct > 0) continue;
        const target = firstEnemy();
        if (!target) {
          t.ct = 0; // pronta a disparar assim que houver alvo
          continue;
        }
        t.ct = 1 / C.FIRE_RATE;
        t.fireT = 1;
        const damage = C.DAMAGE_BY_LEVEL[clamp(t.level, 1, CONFIG.MAX_LEVEL) - 1];
        const color = CONFIG.LEVEL_COLORS[clamp(t.level, 1, CONFIG.MAX_LEVEL) - 1];
        const muzzleY = t.ry - CONFIG.GRID.CELL * 0.3; // boca no topo da torre
        const p = GameState.addProjectile(t.rx, muzzleY, target, damage, color);
        EventBus.emit('tower:fired', { tower: t, projectile: p });
      }
    }

    function hitEnemy(enemy, projectile) {
      enemy.hp -= projectile.damage;
      enemy.hitT = 1;
      EventBus.emit('projectile:hit', { x: projectile.x, y: projectile.y, color: projectile.color });
      if (enemy.hp <= 0) {
        GameState.removeEnemy(enemy);
        GameState.addScore(enemy.score);
        EventBus.emit('enemy:died', enemy);
      }
    }

    function updateProjectiles(dt) {
      const projectiles = GameState.getProjectiles();
      for (let i = projectiles.length - 1; i >= 0; i--) {
        const p = projectiles[i];
        if (p.target.dead) {
          // O alvo caiu com o tiro em voo: segue o da frente, senão dissolve
          const next = firstEnemy();
          if (next) p.target = next;
          else {
            GameState.removeProjectile(p);
            continue;
          }
        }
        const dx = p.target.x - p.x;
        const dy = p.target.y - p.y;
        const d = Math.hypot(dx, dy);
        const step = p.speed * dt;
        if (d <= step + p.target.radius * 0.7) {
          GameState.removeProjectile(p);
          hitEnemy(p.target, p);
          continue;
        }
        p.x += (dx / d) * step;
        p.y += (dy / d) * step;
      }
    }

    function spawnTower() {
      const cells = GameState.emptyCells();
      if (cells.length === 0) {
        EventBus.emit('toast', 'Tabuleiro cheio!');
        return;
      }
      const cell = cells[randInt(0, cells.length - 1)];
      const level = Math.random() < CONFIG.SPAWN_LEVEL2_CHANCE ? 2 : 1;
      const tower = GameState.addTower(level, cell.col, cell.row);
      EventBus.emit('tower:spawned', tower);
    }

    /** Larga a torre arrastada — decide entre mover, fundir ou devolver. */
    function endDrag(pos) {
      const dragged = drag.tower;
      drag = null;

      const cell = cellAt(pos.x, pos.y);
      if (!cell) return; // fora do grid → a interpolação devolve-a à origem

      const target = GameState.towerAt(cell.col, cell.row);

      if (!target) {
        // Célula vazia → mover
        dragged.col = cell.col;
        dragged.row = cell.row;
        return;
      }
      if (target === dragged) return; // largou na própria célula

      if (target.level === dragged.level && target.level < CONFIG.MAX_LEVEL) {
        // ---- FUSÃO ----
        GameState.removeTower(dragged);
        target.level += 1;
        target.popT = 1;
        const points = target.level * 10;
        GameState.addScore(points);
        EventBus.emit('tower:merged', { tower: target, points });
      } else {
        // Níveis diferentes (ou nível máximo) → feedback e devolve
        target.shakeT = 1;
        dragged.shakeT = 1;
        if (target.level === dragged.level) EventBus.emit('toast', 'Nível máximo atingido!');
      }
    }

    return Object.freeze({
      /* ---- API chamada pelo InputController (coords virtuais) ---- */
      pointerDown(pos) {
        if (mode === 'gameover') {
          if (gameOverT > 0.8) newGame(); // pequena espera evita toque acidental
          return;
        }
        if (pointInRect(pos, BUTTON)) {
          buttonPressT = 1;
          spawnTower();
          return;
        }
        const cell = cellAt(pos.x, pos.y);
        if (!cell) return;
        const tower = GameState.towerAt(cell.col, cell.row);
        if (!tower) return;
        drag = { tower, dx: tower.rx - pos.x, dy: tower.ry - pos.y, hover: cell };
      },

      pointerMove(pos) {
        if (!drag) return;
        drag.tower.rx = pos.x + drag.dx;
        drag.tower.ry = pos.y + drag.dy;
        // O alvo de largada é a célula sob o DEDO (não sob a torre) — mais previsível
        drag.hover = cellAt(pos.x, pos.y);
      },

      pointerUp(pos) {
        if (drag) endDrag(pos);
      },

      pointerCancel() {
        drag = null; // a interpolação devolve a torre à célula de origem
      },

      /* ---- Simulação (timestep fixo) ---- */
      update(dt) {
        if (mode === 'playing') {
          updateWave(dt);
          updateEnemies(dt);
          updateTowersCombat(dt);
          updateProjectiles(dt);
        } else {
          gameOverT += dt;
        }

        // As animações das torres continuam em ambos os modos
        const towers = GameState.getTowers();
        for (const t of towers) {
          // Interpola a posição de render até ao centro da célula (exceto se arrastada)
          if (!drag || drag.tower !== t) {
            const c = cellCenter(t.col, t.row);
            const k = Math.min(1, dt * 14);
            t.rx += (c.x - t.rx) * k;
            t.ry += (c.y - t.ry) * k;
          }
          if (t.popT > 0) t.popT = Math.max(0, t.popT - dt * 3);
          if (t.shakeT > 0) t.shakeT = Math.max(0, t.shakeT - dt * 2.5);
        }
        if (buttonPressT > 0) buttonPressT = Math.max(0, buttonPressT - dt * 5);
      },

      /* ---- Leitura para a View ---- */
      getDrag() {
        return drag;
      },
      getButtonPressT() {
        return buttonPressT;
      },
      getWaveInfo() {
        return { state: waveState, timer: waveTimer, remaining: spawnQueue.length };
      },
      getMode() {
        return { mode, t: gameOverT };
      },

      /* ---- Ciclo de vida (usado pelo bootstrap) ---- */
      newGame,
    });
  })();

  /* =============================================================
     6. INPUT — Pointer Events unificados (rato + toque)
        Centralizado num único módulo (CLAUDE.md §3: portabilidade)
     ============================================================= */
  const InputController = (() => {
    let activePointer = null; // ignora multi-toque: só o 1.º dedo conta

    /** Converte coordenadas do ecrã → coordenadas virtuais do jogo. */
    function toVirtual(e) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - rect.left) / rect.width) * CONFIG.VIRTUAL_W,
        y: ((e.clientY - rect.top) / rect.height) * CONFIG.VIRTUAL_H,
      };
    }

    function onDown(e) {
      if (activePointer !== null) return;
      activePointer = e.pointerId;
      try {
        canvas.setPointerCapture(e.pointerId); // continua a receber eventos fora do canvas
      } catch (_) {
        /* alguns browsers antigos podem falhar — o jogo continua funcional */
      }
      GameController.pointerDown(toVirtual(e));
    }

    function onMove(e) {
      if (e.pointerId !== activePointer) return;
      GameController.pointerMove(toVirtual(e));
    }

    function onUp(e) {
      if (e.pointerId !== activePointer) return;
      activePointer = null;
      GameController.pointerUp(toVirtual(e));
    }

    function onCancel(e) {
      if (e.pointerId !== activePointer) return;
      activePointer = null;
      GameController.pointerCancel();
    }

    return Object.freeze({
      init() {
        canvas.addEventListener('pointerdown', onDown);
        canvas.addEventListener('pointermove', onMove);
        canvas.addEventListener('pointerup', onUp);
        canvas.addEventListener('pointercancel', onCancel);
        canvas.addEventListener('contextmenu', (e) => e.preventDefault());
      },
    });
  })();

  /* =============================================================
     7. VIEW — renderização do canvas + efeitos (partículas, toasts)
     ============================================================= */
  const Renderer = (() => {
    let elapsed = 0;
    let scorePunchT = 0; // "pulso" no HUD quando a pontuação muda
    let toast = null; // { msg, life }
    let banner = null; // anúncio central de onda: { text, sub, life, max, color }
    let shakeT = 0; // abanão do ecrã quando a base é atingida
    let vignetteT = 0; // clarão vermelho nas margens ao levar dano
    const particles = [];
    const floaters = []; // textos flutuantes ("+30")
    const rings = []; // anéis de choque nas fusões
    const MAX_PARTICLES = 400;

    // Estrelas decorativas do fundo (geradas uma única vez)
    const stars = Array.from({ length: 36 }, () => ({
      x: Math.random() * CONFIG.VIRTUAL_W,
      y: Math.random() * CONFIG.VIRTUAL_H,
      r: 0.4 + Math.random() * 1.4,
      a: 0.1 + Math.random() * 0.4,
      tw: Math.random() * Math.PI * 2,
    }));

    /* ---------- Efeitos (disparados por eventos do jogo) ---------- */
    function burst(x, y, color, count) {
      for (let i = 0; i < count; i++) {
        if (particles.length >= MAX_PARTICLES) break;
        const ang = Math.random() * Math.PI * 2;
        const spd = 70 + Math.random() * 210;
        const life = 0.45 + Math.random() * 0.4;
        particles.push({
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 60,
          life,
          max: life,
          size: 2.5 + Math.random() * 3.5,
          color: Math.random() < 0.3 ? '#ffffff' : Math.random() < 0.5 ? color : shade(color, 30),
        });
      }
    }

    EventBus.on('tower:merged', ({ tower, points }) => {
      const color = CONFIG.LEVEL_COLORS[tower.level - 1];
      burst(tower.rx, tower.ry, color, 20);
      rings.push({ x: tower.rx, y: tower.ry, r: 16, life: 0.35, max: 0.35, color });
      floaters.push({ x: tower.rx, y: tower.ry - 58, text: `+${points}`, life: 1, color: '#ffe9a8' });
    });

    EventBus.on('tower:spawned', (tower) => {
      burst(tower.rx, tower.ry, '#cdd8ea', 8);
    });

    EventBus.on('enemy:died', (e) => {
      const color = CONFIG.ENEMY_TYPES[e.type].color;
      burst(e.x, e.y, color, e.type === 'tank' ? 26 : 14);
      floaters.push({ x: e.x, y: e.y - 26, text: `+${e.score}`, life: 0.9, color: '#ffe9a8', size: 20 });
    });

    EventBus.on('projectile:hit', ({ x, y, color }) => {
      burst(x, y, color, 4); // faísca curta no impacto
    });

    EventBus.on('toast', (msg) => {
      toast = { msg, life: 1.6 };
    });

    EventBus.on('wave:started', (n) => {
      banner = { text: `ONDA ${n}`, sub: null, life: 1.7, max: 1.7, color: '#e7ecf5' };
    });

    EventBus.on('wave:cleared', ({ wave, bonus }) => {
      banner = { text: `ONDA ${wave} CONCLUÍDA!`, sub: `+${bonus} pontos`, life: 1.9, max: 1.9, color: '#e0c168' };
    });

    EventBus.on('base:damaged', () => {
      shakeT = 1;
      vignetteT = 1;
    });

    EventBus.on('enemy:leaked', (e) => {
      floaters.push({ x: 448, y: 250, text: `-${e.dmg}`, life: 0.9, color: '#c97f8e', size: 22 });
    });

    EventBus.on('game:new', () => {
      // Reinício: descarta efeitos transitórios da partida anterior
      particles.length = 0;
      floaters.length = 0;
      rings.length = 0;
      toast = null;
      banner = null;
      scorePunchT = 0;
      shakeT = 0;
      vignetteT = 0;
    });

    EventBus.on('score:changed', () => {
      scorePunchT = 1;
    });

    /* ---------- Atualização dos efeitos (timestep fixo) ---------- */
    function update(dt) {
      elapsed += dt;

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vy += 300 * dt; // gravidade suave
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.life -= dt;
        if (p.life <= 0) particles.splice(i, 1);
      }
      for (let i = floaters.length - 1; i >= 0; i--) {
        const f = floaters[i];
        f.y -= 46 * dt;
        f.life -= dt;
        if (f.life <= 0) floaters.splice(i, 1);
      }
      for (let i = rings.length - 1; i >= 0; i--) {
        const r = rings[i];
        r.r += 260 * dt;
        r.life -= dt;
        if (r.life <= 0) rings.splice(i, 1);
      }
      if (toast) {
        toast.life -= dt;
        if (toast.life <= 0) toast = null;
      }
      if (banner) {
        banner.life -= dt;
        if (banner.life <= 0) banner = null;
      }
      if (scorePunchT > 0) scorePunchT = Math.max(0, scorePunchT - dt * 4);
      if (shakeT > 0) shakeT = Math.max(0, shakeT - dt * 3);
      if (vignetteT > 0) vignetteT = Math.max(0, vignetteT - dt * 2);
    }

    /* ---------- Camadas de desenho ---------- */
    function drawBackground() {
      const g = ctx.createLinearGradient(0, 0, 0, CONFIG.VIRTUAL_H);
      g.addColorStop(0, '#161a2b');
      g.addColorStop(1, '#0e111d');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, CONFIG.VIRTUAL_W, CONFIG.VIRTUAL_H);

      // Brilho ambiente atrás da trilha
      const glow = ctx.createRadialGradient(270, 240, 20, 270, 240, 280);
      glow.addColorStop(0, 'rgba(124,156,196,0.10)');
      glow.addColorStop(1, 'rgba(124,156,196,0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, CONFIG.VIRTUAL_W, 520);

      // Estrelas subtis a "respirar"
      for (const s of stars) {
        ctx.globalAlpha = s.a * (0.6 + 0.4 * Math.sin(elapsed * 1.5 + s.tw));
        ctx.fillStyle = '#aebbd6';
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    /** Trilha de invasão (topo) — o leito da estrada segue CONFIG.PATH. */
    function drawPath() {
      const road = CONFIG.PATH;

      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      // Leito da estrada
      ctx.strokeStyle = '#232941';
      ctx.lineWidth = 44;
      ctx.beginPath();
      ctx.moveTo(road[0][0], road[0][1]);
      for (let i = 1; i < road.length; i++) ctx.lineTo(road[i][0], road[i][1]);
      ctx.stroke();

      // Linha central tracejada
      ctx.strokeStyle = '#3a4160';
      ctx.lineWidth = 3;
      ctx.setLineDash([14, 12]);
      ctx.beginPath();
      ctx.moveTo(road[0][0], road[0][1]);
      for (let i = 1; i < road.length; i++) ctx.lineTo(road[i][0], road[i][1]);
      ctx.stroke();
      ctx.setLineDash([]);

      // Base do jogador (fim da trilha) — mini castelo
      const bx = 448;
      const by = 300;
      ctx.fillStyle = '#6d7fa3';
      rr(bx - 26, by - 20, 52, 42, 6);
      ctx.fill();
      ctx.fillStyle = '#7e90b4'; // ameias
      rr(bx - 26, by - 30, 12, 12, 2);
      ctx.fill();
      rr(bx - 6, by - 30, 12, 12, 2);
      ctx.fill();
      rr(bx + 14, by - 30, 12, 12, 2);
      ctx.fill();
      ctx.fillStyle = '#2a3049'; // porta
      ctx.beginPath();
      ctx.arc(bx, by + 22, 9, Math.PI, 0);
      ctx.lineTo(bx + 9, by + 22);
      ctx.lineTo(bx - 9, by + 22);
      ctx.fill();
      // Bandeira
      ctx.strokeStyle = '#4a5573';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(bx + 20, by - 30);
      ctx.lineTo(bx + 20, by - 48);
      ctx.stroke();
      ctx.fillStyle = '#c9a86a';
      ctx.beginPath();
      ctx.moveTo(bx + 20, by - 48);
      ctx.lineTo(bx + 38, by - 43);
      ctx.lineTo(bx + 20, by - 38);
      ctx.closePath();
      ctx.fill();

      // Vida da base (barra sob o castelo)
      const hpFrac = clamp(GameState.baseHp / CONFIG.BASE_HP, 0, 1);
      rr(bx - 30, by + 34, 60, 7, 3.5);
      ctx.fillStyle = 'rgba(10,12,20,0.6)';
      ctx.fill();
      if (hpFrac > 0) {
        rr(bx - 30, by + 34, 60 * hpFrac, 7, 3.5);
        ctx.fillStyle = hpFrac > 0.5 ? '#7fae9b' : hpFrac > 0.25 ? '#c9a86a' : '#c97f8e';
        ctx.fill();
      }
    }

    /** Contagem para a próxima onda, no espaço entre a trilha e o arsenal. */
    function drawWaveStatus() {
      if (banner) return; // não competir com o anúncio central
      const info = GameController.getWaveInfo();
      if (info.state !== 'intermission') return;
      const secs = Math.ceil(info.timer);
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = '#8a93a8';
      ctx.font = '600 15px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`ONDA ${GameState.wave + 1} EM ${secs}s`, 270, 425);
      ctx.globalAlpha = 1;
    }

    /** Inimigo: corpo elíptico com "passinho", olhos na direção de marcha. */
    function drawEnemy(e) {
      const spec = CONFIG.ENEMY_TYPES[e.type];
      const walk = Math.sin(elapsed * 9 + e.walkPhase);
      const r = e.radius;
      const x = e.x;
      const y = e.y + walk * 1.4;

      // Sombra no chão
      ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.beginPath();
      ctx.ellipse(x, e.y + r * 0.9, r * 0.8, r * 0.28, 0, 0, Math.PI * 2);
      ctx.fill();

      // Corpo (squash & stretch subtil ao andar)
      const g = ctx.createLinearGradient(x, y - r, x, y + r);
      g.addColorStop(0, shade(spec.color, 26));
      g.addColorStop(1, shade(spec.color, -22));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(x, y, r * (1 + walk * 0.05), r * (1 - walk * 0.05), 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = shade(spec.color, -40);
      ctx.lineWidth = 2;
      ctx.stroke();

      // Olhos virados para a direção de marcha (px/py = perpendicular)
      const cx = x + e.ux * r * 0.42;
      const cy = y + e.uy * r * 0.42 - r * 0.1;
      const gap = r * 0.3;
      const px = -e.uy;
      const py = e.ux;
      for (const side of [1, -1]) {
        ctx.fillStyle = '#f5f7fb';
        ctx.beginPath();
        ctx.arc(cx + px * gap * side, cy + py * gap * side, r * 0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#22273a';
        ctx.beginPath();
        ctx.arc(cx + px * gap * side + e.ux * 2, cy + py * gap * side + e.uy * 2, r * 0.09, 0, Math.PI * 2);
        ctx.fill();
      }

      // Flash branco ao levar dano
      if (e.hitT > 0) {
        ctx.globalAlpha = e.hitT * 0.55;
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.ellipse(x, y, r, r, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      // Barra de vida (aparece após o primeiro dano)
      if (e.hp < e.maxHp) {
        const bw = r * 2.2;
        const frac = clamp(e.hp / e.maxHp, 0, 1);
        rr(x - bw / 2, y - r - 12, bw, 5, 2.5);
        ctx.fillStyle = 'rgba(10,12,20,0.55)';
        ctx.fill();
        if (frac > 0) {
          rr(x - bw / 2, y - r - 12, bw * frac, 5, 2.5);
          ctx.fillStyle = frac > 0.5 ? '#7fae9b' : frac > 0.25 ? '#c9a86a' : '#c97f8e';
          ctx.fill();
        }
      }
    }

    function drawEnemies() {
      for (const e of GameState.getEnemies()) drawEnemy(e);
    }

    /** Anúncio central de onda ("ONDA 3", "ONDA 2 CONCLUÍDA! +30"). */
    function drawBanner() {
      if (!banner) return;
      const t = 1 - banner.life / banner.max; // 0 → 1 ao longo da vida
      const alpha = clamp(Math.min(banner.life * 2.4, t * 8 + 0.1, 1), 0, 1);
      const scale = 1 + 0.12 * (1 - Math.min(1, t * 5)); // "pop" de entrada
      ctx.save();
      ctx.translate(270, 400);
      ctx.scale(scale, scale);
      ctx.globalAlpha = alpha;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '800 42px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.fillText(banner.text, 0, 3);
      ctx.fillStyle = banner.color;
      ctx.fillText(banner.text, 0, 0);
      if (banner.sub) {
        ctx.font = '700 20px "Segoe UI", system-ui, sans-serif';
        ctx.fillStyle = '#e7ecf5';
        ctx.fillText(banner.sub, 0, 38);
      }
      ctx.restore();
      ctx.globalAlpha = 1;
    }

    function drawGrid() {
      const { COLS, ROWS, CELL, GAP, TOP } = CONFIG.GRID;

      // Painel de fundo do arsenal
      rr(GRID_LEFT - 16, TOP - 16, GRID_W + 32, GRID_H + 32, 26);
      ctx.fillStyle = '#161a29';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.globalAlpha = 0.4;
      ctx.fillStyle = '#8a93a8';
      ctx.font = '700 12px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('ARSENAL DE TORRES', GRID_LEFT, TOP - 32);
      ctx.globalAlpha = 1;

      const drag = GameController.getDrag();

      for (let row = 0; row < ROWS; row++) {
        for (let col = 0; col < COLS; col++) {
          const x = GRID_LEFT + col * (CELL + GAP);
          const y = TOP + row * (CELL + GAP);

          rr(x, y, CELL, CELL, 18);
          ctx.fillStyle = '#1d2233';
          ctx.fill();
          ctx.strokeStyle = 'rgba(255,255,255,0.04)';
          ctx.lineWidth = 1.5;
          ctx.stroke();

          // Realce da célula sob o dedo durante o arrasto
          if (drag && drag.hover && drag.hover.col === col && drag.hover.row === row) {
            const target = GameState.towerAt(col, row);
            const valid =
              !target ||
              target === drag.tower ||
              (target.level === drag.tower.level && target.level < CONFIG.MAX_LEVEL);
            rr(x + 3, y + 3, CELL - 6, CELL - 6, 15);
            ctx.fillStyle = valid ? 'rgba(127,174,155,0.18)' : 'rgba(201,127,142,0.18)';
            ctx.fill();
            ctx.strokeStyle = valid ? 'rgba(127,174,155,0.65)' : 'rgba(201,127,142,0.65)';
            ctx.lineWidth = 2.5;
            ctx.stroke();
          }
        }
      }
    }

    function drawTower(t, isDragged) {
      const color = CONFIG.LEVEL_COLORS[clamp(t.level, 1, CONFIG.MAX_LEVEL) - 1];
      const bob = isDragged ? 0 : Math.sin(elapsed * 2.1 + t.bobPhase) * 2.2;
      const shake = t.shakeT > 0 ? Math.sin(elapsed * 55) * 5 * t.shakeT : 0;
      const recoil = 1 + 0.05 * t.fireT; // pequeno "pop" ao disparar
      const scale = (1 + 0.26 * t.popT * t.popT) * (isDragged ? 1.14 : 1) * recoil;
      const s = CONFIG.GRID.CELL * 0.8 * scale;
      const x = t.rx + shake;
      const y = t.ry + bob;

      // Sombra no "chão" enquanto levantada
      if (isDragged) {
        ctx.fillStyle = 'rgba(0,0,0,0.30)';
        ctx.beginPath();
        ctx.ellipse(t.rx, t.ry + CONFIG.GRID.CELL * 0.34, s * 0.42, s * 0.13, 0, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.save();
      // Torres de nível alto ganham um brilho suave (aspiração/status)
      if (t.level >= 6) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 22;
      }

      const g = ctx.createLinearGradient(x, y - s / 2, x, y + s / 2);
      g.addColorStop(0, shade(color, 24));
      g.addColorStop(1, shade(color, -20));
      ctx.fillStyle = g;
      rr(x - s / 2, y - s / 2, s, s, s * 0.28);
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = shade(color, -38);
      ctx.lineWidth = 2.5;
      rr(x - s / 2, y - s / 2, s, s, s * 0.28);
      ctx.stroke();

      // Brilho superior (efeito de vidro)
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      rr(x - s / 2 + 6, y - s / 2 + 5, s - 12, s * 0.32, s * 0.2);
      ctx.fill();

      // Clarão na boca da torre ao disparar
      if (t.fireT > 0.55) {
        ctx.globalAlpha = (t.fireT - 0.55) * 1.8;
        ctx.fillStyle = '#fff2c8';
        ctx.beginPath();
        ctx.arc(x, y - s / 2 - 4, 7 * t.fireT, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      // Número do nível (com sombra para legibilidade)
      const fontSize = Math.round(s * 0.42);
      ctx.font = `800 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(0,0,0,0.28)';
      ctx.fillText(String(t.level), x, y + s * 0.06 + 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(String(t.level), x, y + s * 0.06);
    }

    function drawTowers() {
      const drag = GameController.getDrag();
      const towers = GameState.getTowers();
      for (const t of towers) {
        if (drag && drag.tower === t) continue; // a arrastada desenha-se por cima
        drawTower(t, false);
      }
      if (drag) drawTower(drag.tower, true);
    }

    function drawProjectiles() {
      for (const p of GameState.getProjectiles()) {
        ctx.save();
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 10;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.85)'; // núcleo brilhante
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    function drawEffects() {
      for (const r of rings) {
        const a = r.life / r.max;
        ctx.globalAlpha = a * 0.8;
        ctx.strokeStyle = r.color;
        ctx.lineWidth = 3 * a;
        ctx.beginPath();
        ctx.arc(r.x, r.y, r.r, 0, Math.PI * 2);
        ctx.stroke();
      }
      for (const p of particles) {
        ctx.globalAlpha = clamp(p.life / p.max, 0, 1);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      for (const f of floaters) {
        ctx.globalAlpha = clamp(f.life * 1.6, 0, 1);
        ctx.font = `800 ${f.size || 26}px "Segoe UI", system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        ctx.fillText(f.text, f.x, f.y + 2);
        ctx.fillStyle = f.color;
        ctx.fillText(f.text, f.x, f.y);
      }
      ctx.globalAlpha = 1;
    }

    function drawHUD() {
      // ---- Pílula da pontuação (esquerda) ----
      rr(28, 60, 170, 54, 27);
      ctx.fillStyle = 'rgba(13,16,26,0.72)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#8a93a8';
      ctx.font = '700 11px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('PONTOS', 50, 76);

      // Pulso quando a pontuação muda
      const punch = 1 + 0.22 * scorePunchT;
      ctx.save();
      ctx.translate(50, 96);
      ctx.scale(punch, punch);
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 24px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(String(GameState.score), 0, 0);
      ctx.restore();

      // ---- Pílula das torres (direita) ----
      const capacity = CONFIG.GRID.COLS * CONFIG.GRID.ROWS;
      rr(CONFIG.VIRTUAL_W - 28 - 150, 60, 150, 54, 27);
      ctx.fillStyle = 'rgba(13,16,26,0.72)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.stroke();

      ctx.fillStyle = '#8a93a8';
      ctx.font = '700 11px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('TORRES', CONFIG.VIRTUAL_W - 156, 76);
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 24px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(`${GameState.getTowers().length}/${capacity}`, CONFIG.VIRTUAL_W - 156, 96);

      // ---- Pílula da onda (centro) ----
      rr(215, 60, 110, 54, 27);
      ctx.fillStyle = 'rgba(13,16,26,0.72)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.fillStyle = '#8a93a8';
      ctx.font = '700 11px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('ONDA', 270, 76);
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 24px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(String(Math.max(1, GameState.wave)), 270, 96);
    }

    function drawButton() {
      const pressT = GameController.getButtonPressT();
      const scale = 1 - 0.05 * pressT;
      const cx = BUTTON.x + BUTTON.w / 2;
      const cy = BUTTON.y + BUTTON.h / 2;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(scale, scale);
      ctx.translate(-cx, -cy);

      const g = ctx.createLinearGradient(0, BUTTON.y, 0, BUTTON.y + BUTTON.h);
      g.addColorStop(0, '#5f7bab');
      g.addColorStop(1, '#485f8a');
      rr(BUTTON.x, BUTTON.y, BUTTON.w, BUTTON.h, 30);
      ctx.fillStyle = g;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = '#f2f5fa';
      ctx.font = '800 21px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('+ NOVA TORRE', cx, cy + 1);
      ctx.restore();
    }

    /** Clarão vermelho nas margens quando a base leva dano. */
    function drawVignette() {
      if (vignetteT <= 0) return;
      const g = ctx.createRadialGradient(270, 480, 220, 270, 480, 620);
      g.addColorStop(0, 'rgba(180,70,80,0)');
      g.addColorStop(1, `rgba(180,70,80,${0.38 * vignetteT})`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, CONFIG.VIRTUAL_W, CONFIG.VIRTUAL_H);
    }

    /** Overlay de derrota com pontuação final e reinício por toque. */
    function drawGameOver() {
      const info = GameController.getMode();
      if (info.mode !== 'gameover') return;
      const t = Math.min(1, info.t * 1.6); // fade-in

      ctx.fillStyle = `rgba(8,10,18,${0.78 * t})`;
      ctx.fillRect(0, 0, CONFIG.VIRTUAL_W, CONFIG.VIRTUAL_H);

      ctx.globalAlpha = t;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '800 44px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = '#c97f8e';
      ctx.fillText('A BASE CAIU!', 270, 380);

      ctx.font = '600 20px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = '#aebbd6';
      ctx.fillText(`Alcançaste a onda ${GameState.wave}`, 270, 432);
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 30px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(`${GameState.score} pontos`, 270, 472);

      if (info.t > 0.8) {
        ctx.globalAlpha = t * (0.75 + 0.25 * Math.sin(elapsed * 4));
        ctx.font = '700 19px "Segoe UI", system-ui, sans-serif';
        ctx.fillStyle = '#e7ecf5';
        ctx.fillText('TOCA PARA RECOMEÇAR', 270, 560);
      }
      ctx.globalAlpha = 1;
    }

    function drawToast() {
      if (!toast) return;
      const alpha = clamp(Math.min(toast.life * 3, (1.6 - toast.life) * 6 + 0.2, 1), 0, 1);
      ctx.globalAlpha = alpha;

      ctx.font = '700 17px "Segoe UI", system-ui, sans-serif';
      const w = ctx.measureText(toast.msg).width + 44;
      rr(270 - w / 2, 820, w, 40, 20);
      ctx.fillStyle = 'rgba(20,24,38,0.94)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.10)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = '#e7ecf5';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(toast.msg, 270, 840);
      ctx.globalAlpha = 1;
    }

    function render() {
      // Escala o sistema de coordenadas virtual (540×960) para o canvas físico
      ctx.setTransform(
        canvas.width / CONFIG.VIRTUAL_W,
        0,
        0,
        canvas.height / CONFIG.VIRTUAL_H,
        0,
        0
      );

      // Abanão do ecrã quando a base é atingida
      if (shakeT > 0) {
        ctx.translate(Math.sin(elapsed * 87) * 5 * shakeT, Math.cos(elapsed * 71) * 4 * shakeT);
      }

      drawBackground();
      drawPath();
      drawEnemies();
      drawWaveStatus();
      drawGrid();
      drawTowers();
      drawProjectiles();
      drawEffects();
      drawHUD();
      drawButton();
      drawBanner();
      drawVignette();
      drawGameOver();
      drawToast();
    }

    return Object.freeze({ update, render });
  })();

  /* =============================================================
     8. BOOTSTRAP — canvas responsivo + Game Loop seguro
     ============================================================= */
  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3); // trava DPR p/ poupar GPU em mobile
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
  }

  /* Game Loop: rAF para desenhar, acumulador com timestep fixo para a
     lógica — o jogo corre igual a 60 Hz, 120 Hz ou num telemóvel lento. */
  const STEP_MS = 1000 / CONFIG.LOGIC_HZ;
  let last = 0;
  let acc = 0;

  function frame(now) {
    if (last === 0) last = now; // primeiro frame
    let delta = now - last;
    last = now;

    if (delta > CONFIG.MAX_FRAME_MS) delta = CONFIG.MAX_FRAME_MS; // anti-espiral

    acc += delta;
    while (acc >= STEP_MS) {
      const dt = STEP_MS / 1000;
      GameController.update(dt);
      Renderer.update(dt);
      acc -= STEP_MS;
    }

    Renderer.render();
    requestAnimationFrame(frame);
  }

  /* ---- Arranque ---- */
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(resizeCanvas).observe(canvas);
  } else {
    window.addEventListener('resize', resizeCanvas);
  }
  resizeCanvas();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      last = 0; // re-sincroniza o relógio ao voltar à aba (evita salto gigante)
      acc = 0;
    }
  });

  InputController.init();
  GameController.newGame();
  requestAnimationFrame(frame);

  console.info(
    '%cMergeGuardians-JS%c · protótipo Fase 2 — estado encapsulado em IIFE: não há variáveis globais para manipular. 😉',
    'color:#7c9cc4;font-weight:bold',
    'color:#8a93a8'
  );
})();
