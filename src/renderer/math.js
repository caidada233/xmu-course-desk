'use strict';
/**
 * 零外部依赖 LaTeX → Chromium 原生 MathML 渲染器
 * 针对高校数学/物理课程题干（数分、高代、大物）常见记号专门优化：
 * 支持 $...$、$$...$$、\(...\)、\[...\]、分式、根式、上下标、求和/积分上下限 (\limits)、
 * 希腊字母、数集黑板粗体 (\mathbb)、矩阵环境、括号伸缩与常见关系运算符。
 */
(function initXmuMath(global) {
  const SYMBOLS = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ', rho: 'ρ',
    varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'ϕ',
    varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    forall: '∀', exists: '∃', nexists: '∄', in: '∈', notin: '∉', ni: '∋',
    subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇', subsetneq: '⊊',
    cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
    infty: '∞', partial: '∂', nabla: '∇', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ',
    aleph: 'ℵ', hbar: 'ℏ',
    pm: '±', mp: '∓', times: '×', div: '÷', cdot: '⋅', cdots: '⋯',
    ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱', ast: '∗', star: '⋆',
    circ: '∘', bullet: '∙', oplus: '⊕', otimes: '⊗', perp: '⊥', parallel: '∥',
    angle: '∠', triangle: '△',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
    equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝', ll: '≪', gg: '≫',
    prec: '≺', succ: '≻', mid: '∣', nmid: '∤',
    to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
    Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⟺',
    implies: '⟹', mapsto: '↦', uparrow: '↑', downarrow: '↓',
    nearrow: '↗', searrow: '↘',
    land: '∧', lor: '∨', lnot: '¬', neg: '¬', top: '⊤', bot: '⊥',
    sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭',
    oint: '∮', bigcup: '⋃', bigcap: 'bigcap',
    lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
    langle: '⟨', rangle: '⟩', vert: '|', Vert: '‖',
  };
  SYMBOLS.bigcap = '⋂';

  const BIG_OPS = new Set(['∑', '∏', '∐', '∫', '∬', '∭', '∮', '⋃', '⋂', 'lim', 'sup', 'inf', 'max', 'min', 'det', 'gcd']);
  const FUNC_NAMES = new Set([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
    'sinh', 'cosh', 'tanh', 'ln', 'log', 'exp', 'lim', 'sup', 'inf', 'max', 'min',
    'det', 'dim', 'ker', 'rank', 'tr', 'diag', 'gcd', 'lcm', 'arg', 'deg', 'hom',
  ]);
  const MATHBB = {
    N: 'ℕ', Z: 'ℤ', Q: 'ℚ', R: 'ℝ', C: 'ℂ', F: '𝔽', P: 'ℙ', E: '𝔼', H: 'ℍ', K: '𝕂', S: '𝕊',
  };
  const ACCENTS = {
    hat: '^', widehat: '^', bar: '¯', overline: '¯', tilde: '~', widetilde: '~',
    vec: '→', overrightarrow: '→', dot: '˙', ddot: '¨',
  };

  function escXml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function decodeHtmlEntities(s) {
    return String(s)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ');
  }

  function tokenize(src) {
    const tokens = [];
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 < src.length && !/[a-zA-Z]/.test(src[i + 1])) {
          tokens.push({ t: 'esc', v: src[i + 1] });
          i += 2;
          continue;
        }
        let j = i + 1;
        while (j < src.length && /[a-zA-Z]/.test(src[j])) j += 1;
        tokens.push({ t: 'cmd', v: src.slice(i + 1, j) });
        i = j;
        continue;
      }
      if ('{}_^&'.includes(ch)) {
        tokens.push({ t: ch, v: ch });
        i += 1;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < src.length && /[0-9.]/.test(src[j])) j += 1;
        tokens.push({ t: 'num', v: src.slice(i, j) });
        i = j;
        continue;
      }
      if (/[a-zA-Z]/.test(ch)) {
        tokens.push({ t: 'id', v: ch });
        i += 1;
        continue;
      }
      tokens.push({ t: 'op', v: ch });
      i += 1;
    }
    return tokens;
  }

  function parseLatexToMathML(latex, displayMode) {
    const tokens = tokenize(latex);
    let pos = 0;

    const peek = () => tokens[pos] || null;
    const next = () => tokens[pos++] || null;

    function parseGroupOrAtom() {
      const tk = peek();
      if (!tk) return '<mrow></mrow>';
      if (tk.t === '{') {
        next();
        const inner = parseRow('}');
        if (peek() && peek().t === '}') next();
        return `<mrow>${inner}</mrow>`;
      }
      return parseAtom();
    }

    function readRawTextArg() {
      const tk = peek();
      if (!tk) return '';
      if (tk.t === '{') {
        next();
        const parts = [];
        let depth = 1;
        while (pos < tokens.length && depth > 0) {
          const cur = next();
          if (cur.t === '{') {
            depth += 1;
            parts.push('{');
          } else if (cur.t === '}') {
            depth -= 1;
            if (depth > 0) parts.push('}');
          } else {
            parts.push(cur.v);
          }
        }
        return parts.join('');
      }
      return next().v;
    }

    function parseEnvironment(envName) {
      const rows = [];
      let curRow = [];
      let curCell = [];
      let depth = 0;
      while (pos < tokens.length) {
        const tk = tokens[pos];
        if (tk.t === '{') depth += 1;
        else if (tk.t === '}') depth = Math.max(0, depth - 1);

        if (depth === 0 && tk.t === 'cmd' && tk.v === 'end') {
          next();
          readRawTextArg();
          break;
        }
        if (depth === 0 && tk.t === '&') {
          next();
          curRow.push(curCell);
          curCell = [];
          continue;
        }
        if (depth === 0 && tk.t === 'esc' && tk.v === '\\') {
          next();
          curRow.push(curCell);
          rows.push(curRow);
          curRow = [];
          curCell = [];
          continue;
        }
        curCell.push(next());
      }
      if (curCell.length || curRow.length) {
        curRow.push(curCell);
        rows.push(curRow);
      }

      const tableXml = rows
        .map((r) => {
          const tds = r
            .map((cellTokens) => {
              const subXml = renderSubTokens(cellTokens);
              return `<mtd>${subXml}</mtd>`;
            })
            .join('');
          return `<mtr>${tds}</mtr>`;
        })
        .join('');

      const table = `<mtable>${tableXml}</mtable>`;
      if (envName === 'pmatrix') return `<mrow><mo>(</mo>${table}<mo>)</mo></mrow>`;
      if (envName === 'bmatrix') return `<mrow><mo>[</mo>${table}<mo>]</mo></mrow>`;
      if (envName === 'Bmatrix') return `<mrow><mo>{</mo>${table}<mo>}</mo></mrow>`;
      if (envName === 'vmatrix') return `<mrow><mo>|</mo>${table}<mo>|</mo></mrow>`;
      if (envName === 'Vmatrix') return `<mrow><mo>‖</mo>${table}<mo>‖</mo></mrow>`;
      if (envName === 'cases') return `<mrow><mo>{</mo>${table}</mrow>`;
      return table;
    }

    function renderSubTokens(subTokens) {
      const savedPos = pos;
      const savedLen = tokens.length;
      const copy = tokens.slice();
      tokens.length = 0;
      subTokens.forEach((t) => tokens.push(t));
      pos = 0;
      const out = parseRow(null);
      tokens.length = 0;
      copy.forEach((t) => tokens.push(t));
      pos = savedPos;
      void savedLen;
      return out;
    }

    function parseAtom() {
      const tk = next();
      if (!tk) return '';

      if (tk.t === 'num') return `<mn>${escXml(tk.v)}</mn>`;
      if (tk.t === 'id') return `<mi>${escXml(tk.v)}</mi>`;
      if (tk.t === 'op') return `<mo>${escXml(tk.v)}</mo>`;

      if (tk.t === 'esc') {
        if (tk.v === '{' || tk.v === '}' || tk.v === '|' || tk.v === '%') return `<mo>${escXml(tk.v)}</mo>`;
        if (tk.v === ',' || tk.v === ';' || tk.v === ':' || tk.v === ' ') return '<mspace width="0.22em"></mspace>';
        if (tk.v === '!') return '';
        if (tk.v === '\\') return '<mspace linebreak="newline"></mspace>';
        return `<mo>${escXml(tk.v)}</mo>`;
      }

      if (tk.t === 'cmd') {
        const c = tk.v;
        if (c === 'left' || c === 'right') {
          const delim = next();
          if (!delim || delim.v === '.') return '';
          if (delim.t === 'cmd' && SYMBOLS[delim.v]) return `<mo>${escXml(SYMBOLS[delim.v])}</mo>`;
          return `<mo>${escXml(delim.v)}</mo>`;
        }
        if (c === 'limits' || c === 'nolimits' || c === 'displaystyle' || c === 'textstyle') {
          return '';
        }
        if (c === 'quad') return '<mspace width="1em"></mspace>';
        if (c === 'qquad') return '<mspace width="2em"></mspace>';
        if (c === 'frac' || c === 'dfrac' || c === 'tfrac') {
          const num = parseGroupOrAtom();
          const den = parseGroupOrAtom();
          return `<mfrac>${num}${den}</mfrac>`;
        }
        if (c === 'binom') {
          const top = parseGroupOrAtom();
          const bot = parseGroupOrAtom();
          return `<mrow><mo>(</mo><mfrac linethickness="0">${top}${bot}</mfrac><mo>)</mo></mrow>`;
        }
        if (c === 'sqrt') {
          if (peek() && peek().v === '[') {
            next(); // [
            const degTokens = [];
            while (peek() && peek().v !== ']') degTokens.push(next());
            if (peek() && peek().v === ']') next();
            const degXml = renderSubTokens(degTokens);
            const body = parseGroupOrAtom();
            return `<mroot>${body}<mrow>${degXml}</mrow></mroot>`;
          }
          return `<msqrt>${parseGroupOrAtom()}</msqrt>`;
        }
        if (c === 'mathbb') {
          const arg = readRawTextArg().trim();
          const mapped = [...arg].map((ch) => MATHBB[ch] || ch).join('');
          return `<mi mathvariant="double-struck">${escXml(mapped)}</mi>`;
        }
        if (c === 'mathcal' || c === 'mathscr' || c === 'mathbf' || c === 'mathrm' || c === 'operatorname') {
          const arg = readRawTextArg().trim();
          const variant = c === 'mathbf' ? 'bold' : c === 'mathrm' || c === 'operatorname' ? 'normal' : 'script';
          return `<mi mathvariant="${variant}">${escXml(arg)}</mi>`;
        }
        if (c === 'text' || c === 'textbf' || c === 'textit' || c === 'mbox') {
          const arg = readRawTextArg();
          return `<mtext>${escXml(arg)}</mtext>`;
        }
        if (ACCENTS[c]) {
          const base = parseGroupOrAtom();
          return `<mover accent="true">${base}<mo>${escXml(ACCENTS[c])}</mo></mover>`;
        }
        if (c === 'underline') {
          return `<munder>${parseGroupOrAtom()}<mo>_</mo></munder>`;
        }
        if (c === 'begin') {
          const env = readRawTextArg().trim();
          return parseEnvironment(env);
        }
        if (FUNC_NAMES.has(c)) {
          return `<mi mathvariant="normal">${escXml(c)}</mi>`;
        }
        if (SYMBOLS[c]) {
          const sym = SYMBOLS[c];
          const isIdent = /^[α-ωΑ-Ωℵℏℓℜℑ∅∞]$/.test(sym);
          return isIdent ? `<mi>${escXml(sym)}</mi>` : `<mo>${escXml(sym)}</mo>`;
        }
        return `<mi>${escXml(c)}</mi>`;
      }

      if (tk.t === '{') {
        const inner = parseRow('}');
        if (peek() && peek().t === '}') next();
        return `<mrow>${inner}</mrow>`;
      }
      return '';
    }

    function isUnderOverBase(xml) {
      for (const op of BIG_OPS) {
        if (xml.includes(`>${op}</m`)) return true;
      }
      return false;
    }

    function parseScripted() {
      let base = parseAtom();
      if (!base) return '';

      let useLimits = displayMode && isUnderOverBase(base);
      while (peek() && peek().t === 'cmd' && (peek().v === 'limits' || peek().v === 'nolimits')) {
        useLimits = next().v === 'limits';
      }

      let sub = null;
      let sup = null;
      while (peek() && (peek().t === '_' || peek().t === '^' || (peek().t === 'cmd' && (peek().v === 'limits' || peek().v === 'nolimits')))) {
        if (peek().t === 'cmd') {
          useLimits = next().v === 'limits';
          continue;
        }
        const kind = next().t;
        const arg = parseGroupOrAtom();
        if (kind === '_') sub = arg;
        else sup = arg;
      }

      if (sub && sup) {
        return useLimits ? `<munderover>${base}${sub}${sup}</munderover>` : `<msubsup>${base}${sub}${sup}</msubsup>`;
      }
      if (sub) return useLimits ? `<munder>${base}${sub}</munder>` : `<msub>${base}${sub}</msub>`;
      if (sup) return useLimits ? `<mover>${base}${sup}</mover>` : `<msup>${base}${sup}</msup>`;
      return base;
    }

    function parseRow(stopToken) {
      const out = [];
      while (pos < tokens.length) {
        const tk = peek();
        if (stopToken && tk.t === stopToken) break;
        if (tk.t === '}') break;
        const node = parseScripted();
        if (node) out.push(node);
      }
      return out.join('');
    }

    const body = parseRow(null);
    const disp = displayMode ? ' display="block"' : '';
    return `<math xmlns="http://www.w3.org/1998/Math/MathML"${disp}><mrow>${body}</mrow></math>`;
  }

  /**
   * 在已安全清洗的 HTML 字符串上，跳过 HTML 标签内部属性，只把文本节点中的 LaTeX 公式替换为 <math>
   */
  function renderMathInHtml(safeHtml) {
    if (!safeHtml || !/[$\\]/.test(safeHtml)) return safeHtml || '';
    // 按 HTML 标签切分，只处理标签外的文本片段
    const parts = String(safeHtml).split(/(<[^>]+>)/g);
    let inCode = 0;

    return parts
      .map((seg) => {
        if (seg.startsWith('<')) {
          if (/^<(pre|code)\b/i.test(seg)) inCode += 1;
          else if (/^<\/(pre|code)\b/i.test(seg)) inCode = Math.max(0, inCode - 1);
          return seg;
        }
        if (inCode > 0 || !/[$\\]/.test(seg)) return seg;

        // 1. 块级 $$...$$ 或 \[...\]
        let out = seg.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (_m, a, b) => {
          const raw = decodeHtmlEntities(a != null ? a : b);
          try {
            return `<span class="math-block">${parseLatexToMathML(raw, true)}</span>`;
          } catch {
            return _m;
          }
        });

        // 2. 行内 \(...\) 或 $...$（排除货币数字如 $100 $20）
        out = out.replace(/\\\(([\s\S]+?)\\\)|\$(?!\s)([^$\n]+?)(?<!\s)\$/g, (m, a, b) => {
          const expr = a != null ? a : b;
          if (a == null && /^\d+([.,]\d+)?$/.test(expr.trim())) return m;
          const raw = decodeHtmlEntities(expr);
          try {
            return `<span class="math-inline">${parseLatexToMathML(raw, false)}</span>`;
          } catch {
            return m;
          }
        });
        return out;
      })
      .join('');
  }

  global.XmuMath = { parseLatexToMathML, renderMathInHtml };
})(window);
