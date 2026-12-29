// Self-contained Cloudmail demo engine: synthetic dataset, search, Screener, piles, labels, drafts, forwarding,
// and procedural PNG generation. Pure ES2023 with zero external dependencies so the same module runs in both the
// Cloudflare Worker (stateless reads) and the visitor's browser tab (isolated per-tab mutations).
// @ts-check

/**
 * Creates a fresh, isolated Cloudmail demo store seeded with 100% synthetic `.example` mail.
 * All helpers stay scoped inside this function so concatenating minified modules never collides on top-level names.
 * @param {number} [now]
 * @param {string} [origin]
 */
export function createDemoEngine(now = Date.now(), origin = "") {
  const MIN = 60_000;
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const LABEL_COLORS = ["#d93f0b", "#0e8a16", "#1d76db", "#b60205", "#5319e7", "#fbca04", "#006b75", "#e99695"];
  const COLOR_RE = /^#[0-9a-f]{6}$/;
  const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
  const MAX_PAGE_LIMIT = 200;
  const MAX_SEND_DELAY_S = 30;
  const ATTACHMENT_KINDS = {
    any: { mime: [], ext: [] },
    images: { mime: ["image/"], ext: ["jpg", "jpeg", "png", "gif", "webp", "heic", "svg", "bmp", "tiff"] },
    pdfs: { mime: ["application/pdf"], ext: ["pdf"] },
    calendar_invites: { mime: ["text/calendar"], ext: ["ics"] },
    documents: {
      mime: [
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml",
        "application/vnd.oasis.opendocument.text",
        "application/rtf",
        "text/rtf",
      ],
      ext: ["doc", "docx", "odt", "rtf", "txt", "md", "pages"],
    },
    spreadsheets: {
      mime: [
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml",
        "application/vnd.oasis.opendocument.spreadsheet",
        "text/csv",
      ],
      ext: ["xls", "xlsx", "ods", "csv", "numbers"],
    },
    presentations: {
      mime: [
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.presentationml",
        "application/vnd.oasis.opendocument.presentation",
      ],
      ext: ["ppt", "pptx", "odp", "key"],
    },
    media: { mime: ["audio/", "video/"], ext: ["mp3", "m4a", "wav", "ogg", "flac", "mp4", "mov", "m4v", "mkv", "webm", "avi"] },
    zip_files: {
      mime: ["application/zip", "application/x-zip-compressed", "application/gzip", "application/x-tar", "application/x-7z-compressed", "application/vnd.rar"],
      ext: ["zip", "gz", "tgz", "tar", "7z", "rar"],
    },
  };

  let seq = 1;
  /** @param {string} prefix */
  const nextId = (prefix) => `${prefix}_demo_${seq++}`;
  const clock = () => Date.now();

  /** @param {string} s */
  const norm = (s) => String(s ?? "").trim().toLowerCase();

  /** @param {string} email */
  const isCatchAll = (email) => norm(email).startsWith("*@");

  /** @param {string} email */
  const isConcreteEmail = (email) => {
    const e = norm(email);
    return /^[^@\s*]+@[^@\s*]+\.[^@\s*]+$/.test(e);
  };

  /** @param {string} s */
  function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /** @param {string} text */
  function textToHtml(text) {
    const linked = escapeHtml(text).replace(/https?:\/\/[^\s<]+/g, (m) => `<a href="${m}">${m}</a>`);
    return `<div style="font-family: sans-serif; white-space: pre-wrap;">${linked}</div>`;
  }

  /** @param {string} text */
  function makeSnippet(text) {
    const lines = String(text ?? "").split("\n");
    const kept = [];
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith(">")) continue;
      if (/^On .+wrote:$/.test(t)) break;
      if (t === "--") break;
      kept.push(t);
    }
    return kept.join(" ").replace(/\s+/g, " ").trim().slice(0, 200);
  }

  /** @param {string} html */
  function stripHtml(html) {
    return html
      .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Parses `"Name <a@b.example>, c@d.example"` or string arrays into `{ name, email }[]`.
   * @param {unknown} input
   * @returns {{name: string, email: string}[]}
   */
  function parseAddresses(input) {
    if (!input) return [];
    const items = Array.isArray(input) ? input : [input];
    /** @type {{name: string, email: string}[]} */
    const out = [];
    for (const raw of items) {
      if (typeof raw === "object" && raw !== null && "email" in raw) {
        const email = norm(/** @type {any} */ (raw).email);
        if (email.includes("@")) out.push({ name: String(/** @type {any} */ (raw).name ?? "").trim(), email });
        continue;
      }
      if (typeof raw !== "string") continue;
      // Split on commas outside quotes.
      const parts = [];
      let cur = "";
      let inQuote = false;
      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '"') inQuote = !inQuote;
        if (ch === "," && !inQuote) {
          parts.push(cur);
          cur = "";
        } else cur += ch;
      }
      if (cur) parts.push(cur);
      for (const p of parts) {
        const s = p.trim();
        if (!s) continue;
        const m = s.match(/^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>$/);
        if (m) {
          const name = m[1].trim().replace(/^"(.*)"$/, "$1").trim();
          const email = norm(m[2]);
          if (email.includes("@")) out.push({ name, email });
        } else {
          const email = norm(s);
          if (email.includes("@")) out.push({ name: "", email });
        }
      }
    }
    return out;
  }

  /** @param {string} b64 */
  function base64ToBytes(b64) {
    const clean = b64.replace(/\s+/g, "");
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ---------- procedural zero-dep indexed PNG generator ----------

  /**
   * Builds a valid 8-bit palette PNG using RFC 1950/1951 stored DEFLATE blocks (zero external deps, runs in Workers & browsers).
   * @param {number} width
   * @param {number} height
   * @param {[number, number, number][]} palette
   * @param {(x: number, y: number) => number} pixelAt
   * @returns {Uint8Array}
   */
  function makeIndexedPng(width, height, palette, pixelAt) {
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    /** @param {Uint8Array} buf */
    const crc32 = (buf) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    /** @param {string} type @param {Uint8Array} data */
    const chunk = (type, data) => {
      const out = new Uint8Array(12 + data.length);
      const view = new DataView(out.buffer);
      view.setUint32(0, data.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
      return out;
    };

    const raw = new Uint8Array(height * (1 + width));
    for (let y = 0; y < height; y++) {
      const row = y * (1 + width);
      raw[row] = 0; // filter: None
      for (let x = 0; x < width; x++) raw[row + 1 + x] = pixelAt(x, y) & 0xff;
    }

    // Wrap raw scanlines in valid zlib stored DEFLATE blocks (no compression library needed).
    const maxBlock = 65535;
    const blockCount = Math.max(1, Math.ceil(raw.length / maxBlock));
    const zlib = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
    zlib[0] = 0x78;
    zlib[1] = 0x01;
    let pos = 2;
    let s1 = 1;
    let s2 = 0;
    for (let i = 0; i < raw.length; i++) {
      s1 = (s1 + raw[i]) % 65521;
      s2 = (s2 + s1) % 65521;
    }
    for (let offset = 0; offset < raw.length || offset === 0; offset += maxBlock) {
      const len = Math.min(maxBlock, raw.length - offset);
      const last = offset + len >= raw.length ? 1 : 0;
      zlib[pos++] = last;
      zlib[pos++] = len & 0xff;
      zlib[pos++] = (len >>> 8) & 0xff;
      const nlen = (~len) & 0xffff;
      zlib[pos++] = nlen & 0xff;
      zlib[pos++] = (nlen >>> 8) & 0xff;
      zlib.set(raw.subarray(offset, offset + len), pos);
      pos += len;
      if (last) break;
    }
    const adler = ((s2 << 16) | s1) >>> 0;
    const zv = new DataView(zlib.buffer);
    zv.setUint32(pos, adler);

    const ihdr = new Uint8Array(13);
    const hv = new DataView(ihdr.buffer);
    hv.setUint32(0, width);
    hv.setUint32(4, height);
    ihdr.set([8, 3, 0, 0, 0], 8); // 8-bit indexed color

    const plte = new Uint8Array(palette.length * 3);
    for (let i = 0; i < palette.length; i++) {
      plte[i * 3] = palette[i][0];
      plte[i * 3 + 1] = palette[i][1];
      plte[i * 3 + 2] = palette[i][2];
    }

    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const parts = [sig, chunk("IHDR", ihdr), chunk("PLTE", plte), chunk("IDAT", zlib), chunk("IEND", new Uint8Array(0))];
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let cursor = 0;
    for (const p of parts) {
      out.set(p, cursor);
      cursor += p.length;
    }
    return out;
  }

  /** @type {Uint8Array|null} */
  let trailMapCache = null;
  function getTrailMapPng() {
    if (trailMapCache) return trailMapCache;
    /** @type {[number, number, number][]} */
    const palette = [
      [232, 240, 230], // 0: valley mist
      [208, 224, 205], // 1: lower ridge
      [180, 206, 178], // 2: mid slope
      [148, 184, 152], // 3: upper pine
      [118, 158, 128], // 4: peak
      [196, 212, 193], // 5: contour line
      [217, 119, 6],   // 6: amber trail
      [37, 99, 235],   // 7: water stop
      [255, 255, 255], // 8: marker ring
      [30, 41, 59],    // 9: border frame
    ];
    const W = 240;
    const H = 150;
    trailMapCache = makeIndexedPng(W, H, palette, (x, y) => {
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) return 9;
      // Two water stops along the ridge trail.
      const stops = [
        [78, 92],
        [176, 56],
      ];
      for (const [sx, sy] of stops) {
        const d2 = (x - sx) * (x - sx) + (y - sy) * (y - sy);
        if (d2 <= 30) return 7;
        if (d2 <= 56) return 8;
      }
      // Smooth curved trail across the map.
      const ty = 114 - 0.34 * x + Math.sin(x / 22) * 12;
      if (x >= 20 && x <= 220 && Math.abs(y - ty) <= 2.3 && Math.floor(x / 6) % 2 === 0) return 6;
      // Topographic elevation field.
      const e1 = Math.exp(-(((x - 86) ** 2 + (y - 68) ** 2) / 3600));
      const e2 = Math.exp(-(((x - 182) ** 2 + (y - 98) ** 2) / 4200));
      const elev = e1 * 0.85 + e2 * 0.72 + (1 - y / H) * 0.28;
      const band = Math.min(4, Math.floor(elev * 4.2));
      if (Math.abs(elev * 4.2 - Math.round(elev * 4.2)) < 0.05) return 5;
      return band;
    });
    return trailMapCache;
  }

  /** @type {Uint8Array|null} */
  let coverPngCache = null;
  function getCoverPng() {
    if (coverPngCache) return coverPngCache;
    /** @type {[number, number, number][]} */
    const palette = [
      [246, 239, 228], // 0: warm paper
      [226, 189, 148], // 1: autumn gold
      [182, 92, 54],   // 2: terracotta
      [122, 62, 29],   // 3: deep chestnut
      [62, 92, 74],    // 4: pine cloth
      [54, 72, 108],   // 5: slate navy
      [242, 224, 198], // 6: page edge
    ];
    const W = 320;
    const H = 120;
    coverPngCache = makeIndexedPng(W, H, palette, (x, y) => {
      // Warm autumn sun arc on left.
      const dx = x - 78;
      const dy = y - 62;
      if (dx * dx + dy * dy < 32 * 32) return 1;
      // Stylized book spines standing on a shelf on right.
      if (y >= 96 && y <= 102 && x >= 24 && x <= 296) return 3;
      const books = [
        [156, 24, 30, 2],
        [182, 20, 42, 4],
        [204, 26, 24, 5],
        [232, 18, 36, 3],
        [252, 24, 28, 1],
      ];
      for (const [bx, bw, top, col] of books) {
        if (x >= bx && x < bx + bw && y >= top && y < 96) {
          if (y === top + 8 || y === top + 10) return 6;
          return col;
        }
      }
      return 0;
    });
    return coverPngCache;
  }

  // ---------- seeded data ----------

  const USER = { name: "Alex Rivera" };
  const MAILBOXES = [
    {
      email: "alex@acme.example",
      name: "Alex Rivera",
      screen: true,
      position: 0,
      reply_notes: "Keep replies concise and direct. Sign off as Alex.",
    },
    {
      email: "support@acme.example",
      name: "Acme Support",
      screen: false,
      position: 1,
      reply_notes: "Warm, clear, and direct. Include the invoice or ticket number. Sign off: Alex — Acme Support.",
    },
    {
      email: "*@acme.example",
      name: "Alex Rivera",
      screen: true,
      position: 2,
      reply_notes: "Reply from the exact catch-all alias this thread arrived at.",
    },
  ];

  const coverUrl = origin ? `${origin}/assets/fernhill-cover.png` : "https://cloudmail-demo.ferdousbhai.com/assets/fernhill-cover.png";
  const PACKING_TEXT = [
    "Saturday Ridge Loop — Packing List",
    "==================================",
    "",
    "- 2L water (refill at Mile 4.2 & Mile 7.8 markers on trail-map.png)",
    "- Light rain shell + fleece midlayer",
    "- Headlamp (just in case we linger at the summit)",
    "- Sandwiches, trail mix, thermos of coffee",
    "- Meet at North Car Park at 08:00 sharp",
    "",
  ].join("\n");

  /** @type {Map<string, {email: string, name: string, status: "approved"|"blocked"|"pending", decided_at: number|null}>} */
  const senders = new Map();
  /** @type {Map<string, {id: string, name: string, color: string}>} */
  const labelsMap = new Map();
  /** @type {Map<string, Set<string>>} */
  const threadLabels = new Map();
  /** @type {Map<string, any>} */
  const threadsMap = new Map();
  /** @type {Map<string, any>} */
  const messagesMap = new Map();
  /** @type {Map<string, any>} */
  const draftsMap = new Map();
  /** @type {Map<string, {id: string, filename: string, mime_type: string, size: number, bytes: Uint8Array, inline: boolean}>} */
  const attachmentsMap = new Map();

  /** @param {string} email @param {string} name @param {"approved"|"blocked"|"pending"} status */
  function seedSender(email, name, status) {
    const e = norm(email);
    senders.set(e, { email: e, name, status, decided_at: status === "pending" ? null : now - 10 * DAY });
  }

  /** @param {string} id @param {string} name @param {string} color */
  function seedLabel(id, name, color) {
    labelsMap.set(id, { id, name, color });
  }

  /** @param {string} tid @param {string[]} lids */
  function tagThread(tid, lids) {
    threadLabels.set(tid, new Set(lids));
  }

  /** @param {any} a */
  function seedAttachment(a) {
    attachmentsMap.set(a.id, a);
    return { id: a.id, filename: a.filename, mime_type: a.mime_type, size: a.size, inline: !!a.inline };
  }

  /**
   * @param {{
   *   id: string,
   *   subject: string,
   *   folder: "inbox"|"screener"|"archive"|"blocked",
   *   to_address: string,
   *   unread?: boolean,
   *   starred?: boolean,
   *   reply_later?: boolean,
   *   set_aside?: boolean,
   *   snoozed_until?: number|null,
   *   labels?: string[],
   *   messages: Array<{
   *     id: string,
   *     outgoing?: boolean,
   *     from: {name: string, email: string},
   *     to: {name: string, email: string}[],
   *     cc?: {name: string, email: string}[],
   *     reply_to?: {name: string, email: string}[],
   *     subject?: string,
   *     date: number,
   *     text: string,
   *     html?: string|null,
   *     auth?: any,
   *     attachments?: any[],
   *   }>,
   * }} spec
   */
  function seedThread(spec) {
    const msgs = spec.messages.map((m) => {
      const msg = {
        id: m.id,
        thread_id: spec.id,
        outgoing: !!m.outgoing,
        from: { name: m.from.name, email: norm(m.from.email) },
        to: m.to.map((a) => ({ name: a.name, email: norm(a.email) })),
        cc: (m.cc ?? []).map((a) => ({ name: a.name, email: norm(a.email) })),
        reply_to: (m.reply_to ?? []).map((a) => ({ name: a.name, email: norm(a.email) })),
        subject: m.subject ?? spec.subject,
        date: m.date,
        text: m.text,
        html: m.html ?? null,
        message_id: `<${m.id}@acme.example>`,
        auth: m.auth ?? null,
        attachments: m.attachments ?? [],
      };
      messagesMap.set(msg.id, msg);
      return msg;
    });
    const last = msgs[msgs.length - 1];
    const firstIncoming = msgs.find((m) => !m.outgoing) ?? msgs[0];
    const lastSent = [...msgs].reverse().find((m) => m.outgoing) ?? null;
    threadsMap.set(spec.id, {
      id: spec.id,
      subject: spec.subject,
      folder: spec.folder,
      snippet: makeSnippet(last.text),
      from: last.outgoing ? firstIncoming.from : last.from,
      sender_email: norm(firstIncoming.from.email),
      to_address: norm(spec.to_address),
      message_count: msgs.length,
      unread: !!spec.unread,
      has_attachments: msgs.some((m) => m.attachments.some((/** @type {any} */ a) => !a.inline)),
      last_at: last.date,
      last_sent_at: lastSent ? lastSent.date : null,
      starred: !!spec.starred,
      reply_later: !!spec.reply_later,
      set_aside: !!spec.set_aside,
      snoozed_until: spec.snoozed_until ?? null,
    });
    if (spec.labels?.length) tagThread(spec.id, spec.labels);
  }

  function seedAll() {
    senders.clear();
    labelsMap.clear();
    threadLabels.clear();
    threadsMap.clear();
    messagesMap.clear();
    draftsMap.clear();
    attachmentsMap.clear();

    // Labels
    seedLabel("l_finance", "Finance", "#0e8a16");
    seedLabel("l_personal", "Personal", "#d93f0b");
    seedLabel("l_product", "Product", "#1d76db");
    seedLabel("l_travel", "Travel", "#5319e7");

    // Approved senders
    seedSender("maya@chen.example", "Maya Chen", "approved");
    seedSender("sam@okafor.example", "Sam Okafor", "approved");
    seedSender("news@fernhill.example", "Fernhill Press", "approved");
    seedSender("ines@duarte.example", "Ines Duarte", "approved");
    seedSender("billing@cf-receipts.example", "Cloudflare Billing", "approved");
    seedSender("tickets@rail.example", "Northern Rail", "approved");
    seedSender("liam@edgecast.example", "Liam Novak", "approved");
    seedSender("bookings@nordicair.example", "Nordic Air", "approved");
    seedSender("renewals@domains.example", "Registrar Alerts", "approved");
    seedSender("priya@nair.example", "Priya Nair", "approved");
    seedSender("digest@rustweekly.example", "Rust Weekly", "approved");

    // Pending Screener senders
    seedSender("billing@cloud-verify.example", "Cloud Billing", "pending");
    seedSender("jordan@pike-studio.example", "Jordan Pike", "pending");
    seedSender("offers@metricpulse.example", "MetricPulse", "pending");

    const okAuth = (/** @type {string} */ domain) => ({
      dmarc: "pass",
      spf: "pass",
      dkim: "pass",
      spam_score: 0.1,
      dkim_domains: [domain],
      spf_envelope: "pass",
      verified: true,
    });

    // ---- THE SCREENER (3 pending senders, incl. unverified/spoofed DMARC warning) ----
    seedThread({
      id: "t_spoof",
      subject: "Action required: confirm payout bank details",
      folder: "screener",
      to_address: "billing@acme.example",
      unread: true,
      messages: [
        {
          id: "m_spoof_1",
          from: { name: "Cloud Billing", email: "billing@cloud-verify.example" },
          to: [{ name: "", email: "billing@acme.example" }],
          date: now - 42 * MIN,
          text: "Your scheduled payout is on hold.\n\nPlease confirm your bank routing number within 24 hours to avoid interruption:\nhttps://cloud-verify.example/payout-check\n\nCloud Billing Team",
          auth: {
            dmarc: "fail",
            spf: "fail",
            dkim: "none",
            spam_score: 6.4,
            dkim_domains: [],
            spf_envelope: "fail",
            verified: false,
          },
        },
      ],
    });

    seedThread({
      id: "t_pike",
      subject: "Quick intro + v2 onboarding feedback",
      folder: "screener",
      to_address: "partnerships@acme.example",
      unread: true,
      messages: [
        {
          id: "m_pike_1",
          from: { name: "Jordan Pike", email: "jordan@pike-studio.example" },
          to: [{ name: "", email: "partnerships@acme.example" }],
          date: now - 3 * HOUR,
          text: "Hi Alex,\n\nMaya passed on your partnerships@acme.example address. I tried the v2 setup flow this morning — super clean, and I have two small notes on the domain checklist if you'd like to swap notes for 15 minutes next week.\n\nBest,\nJordan",
          auth: okAuth("pike-studio.example"),
        },
      ],
    });

    seedThread({
      id: "t_promo",
      subject: "48 hours left: boost open rates by 340%",
      folder: "screener",
      to_address: "press@acme.example",
      unread: true,
      messages: [
        {
          id: "m_promo_1",
          from: { name: "MetricPulse", email: "offers@metricpulse.example" },
          to: [{ name: "", email: "press@acme.example" }],
          date: now - 8 * HOUR,
          text: "Ready to supercharge your outbound sequences? Lock in 70% off our annual growth tier before Friday midnight.\n\nReply STOP to opt out, or grab a 15-minute slot on our calendar.",
          auth: okAuth("metricpulse.example"),
        },
      ],
    });

    // ---- INBOX: NEW FOR YOU (3 unread) ----
    seedThread({
      id: "t_dinner",
      subject: "Dinner on Friday?",
      folder: "inbox",
      to_address: "alex@acme.example",
      unread: true,
      labels: ["l_personal"],
      messages: [
        {
          id: "m_dinner_1",
          from: { name: "Maya Chen", email: "maya@chen.example" },
          to: [{ name: "Alex Rivera", email: "alex@acme.example" }],
          date: now - 28 * HOUR,
          text: "Hey! Are you free Friday evening? Thinking that new Lebanese spot on Dale Street around 7.",
          auth: okAuth("chen.example"),
        },
        {
          id: "m_dinner_2",
          outgoing: true,
          from: { name: "Alex Rivera", email: "alex@acme.example" },
          to: [{ name: "Maya Chen", email: "maya@chen.example" }],
          subject: "Re: Dinner on Friday?",
          date: now - 26 * HOUR,
          text: "Yes please! 7 works great. Want me to grab a table for four?",
        },
        {
          id: "m_dinner_3",
          from: { name: "Maya Chen", email: "maya@chen.example" },
          to: [{ name: "Alex Rivera", email: "alex@acme.example" }],
          subject: "Re: Dinner on Friday?",
          date: now - 18 * MIN,
          text: "Already booked for 4 under Chen. Sam is bringing the printed trail map too — see you at 7!\n\n> Yes please! 7 works great. Want me to grab a table for four?",
          auth: okAuth("chen.example"),
        },
      ],
    });

    const mapBytes = getTrailMapPng();
    const listBytes = new TextEncoder().encode(PACKING_TEXT);
    const mapAtt = seedAttachment({
      id: "att_trail_map",
      filename: "trail-map.png",
      mime_type: "image/png",
      size: mapBytes.byteLength,
      bytes: mapBytes,
      inline: false,
    });
    const listAtt = seedAttachment({
      id: "att_packing_list",
      filename: "packing-list.txt",
      mime_type: "text/plain",
      size: listBytes.byteLength,
      bytes: listBytes,
      inline: false,
    });

    seedThread({
      id: "t_trail",
      subject: "Trail map & packing notes for Saturday",
      folder: "inbox",
      to_address: "alex@acme.example",
      unread: true,
      starred: true,
      labels: ["l_travel", "l_personal"],
      messages: [
        {
          id: "m_trail_1",
          from: { name: "Sam Okafor", email: "sam@okafor.example" },
          to: [{ name: "Alex Rivera", email: "alex@acme.example" }],
          date: now - 2 * HOUR,
          text: "Here's the ridge loop we talked about, with both water stops marked in blue.\n\nI attached the route map and a short packing list so we don't forget headlamps or filters.\n\nMeet at the north car park at 8?",
          auth: okAuth("okafor.example"),
          attachments: [mapAtt, listAtt],
        },
      ],
    });

    seedThread({
      id: "t_fernhill",
      subject: "Autumn catalogue & reading night",
      folder: "inbox",
      to_address: "reading@acme.example",
      unread: true,
      labels: ["l_personal"],
      messages: [
        {
          id: "m_fernhill_1",
          from: { name: "Fernhill Press", email: "news@fernhill.example" },
          to: [{ name: "", email: "reading@acme.example" }],
          date: now - 5 * HOUR,
          text: "New essays and field guides for autumn, plus a reading at the bookshop on the 14th.\n\nBrowse the catalogue: https://fernhill.example/catalogue",
          html: `<div style="max-width:560px;margin:auto;font-family:Georgia,serif;color:#2c2620"><h1 style="color:#7a3e1d;margin:0 0 12px;font-size:22px">Autumn at Fernhill</h1><img src="${coverUrl}" width="320" height="120" alt="Autumn catalogue shelf" style="border-radius:6px;display:block;margin:0 0 14px"><p>New essays, field guides, and small-press translations arriving this month, plus an evening reading at the shop on the 14th.</p><p style="margin-top:16px"><a href="https://fernhill.example/catalogue" style="color:#7a3e1d;font-weight:600">Browse the autumn catalogue &rarr;</a></p></div>`,
          auth: okAuth("fernhill.example"),
        },
      ],
    });

    // ---- INBOX: PREVIOUSLY SEEN (4 read) ----
    seedThread({
      id: "t_invoice",
      subject: "Re: Invoice #2291 — annual renewal",
      folder: "inbox",
      to_address: "support@acme.example",
      unread: false,
      labels: ["l_finance"],
      messages: [
        {
          id: "m_invoice_1",
          from: { name: "Ines Duarte", email: "ines@duarte.example" },
          to: [{ name: "Acme Support", email: "support@acme.example" }],
          subject: "Invoice #2291 — annual renewal",
          date: now - 28 * HOUR,
          text: "Hi Support,\n\nCould you resend the VAT receipt for invoice #2291? Finance needs it before wiring the renewal.\n\nThanks,\nInes",
          auth: okAuth("duarte.example"),
        },
        {
          id: "m_invoice_2",
          outgoing: true,
          from: { name: "Acme Support", email: "support@acme.example" },
          to: [{ name: "Ines Duarte", email: "ines@duarte.example" }],
          subject: "Re: Invoice #2291 — annual renewal",
          date: now - 25 * HOUR,
          text: "Hi Ines,\n\nUpdated VAT receipt for invoice #2291 is on your account portal now. Let me know if Finance needs anything else.\n\nAlex — Acme Support",
        },
        {
          id: "m_invoice_3",
          from: { name: "Ines Duarte", email: "ines@duarte.example" },
          to: [{ name: "Acme Support", email: "support@acme.example" }],
          subject: "Re: Invoice #2291 — annual renewal",
          date: now - 20 * HOUR,
          text: "Paid this morning, thank you! Everything matched up.",
          auth: okAuth("duarte.example"),
        },
      ],
    });

    seedThread({
      id: "t_roadmap",
      subject: "Q3 roadmap notes & book club pick",
      folder: "inbox",
      to_address: "alex@acme.example",
      unread: false,
      labels: ["l_product"],
      messages: [
        {
          id: "m_roadmap_1",
          from: { name: "Sam Okafor", email: "sam@okafor.example" },
          to: [{ name: "Alex Rivera", email: "alex@acme.example" }],
          date: now - 2 * DAY,
          text: "Two quick things:\n\n1. Do you have the p95 latency numbers from the Worker cold-start benchmark?\n2. For book club next month, I'm voting for The Overstory. Thoughts?",
          auth: okAuth("okafor.example"),
        },
      ],
    });

    seedThread({
      id: "t_receipt",
      subject: "Receipt: Workers Paid plan ($5.00)",
      folder: "inbox",
      to_address: "billing@acme.example",
      unread: false,
      labels: ["l_finance"],
      messages: [
        {
          id: "m_receipt_1",
          from: { name: "Cloudflare Billing", email: "billing@cf-receipts.example" },
          to: [{ name: "", email: "billing@acme.example" }],
          date: now - 3 * DAY,
          text: "Thanks for your monthly payment of $5.00 (Workers Paid plan — Email Routing, Email Sending, D1, R2, Durable Objects included).",
          html: `<div style="font-family:system-ui,-apple-system,sans-serif;padding:20px;border:1px solid #e5e7eb;border-radius:8px;max-width:480px"><div style="font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#6b7280">Monthly Receipt</div><h2 style="margin:6px 0 12px;color:#111827">Workers Paid &mdash; $5.00</h2><p style="margin:0 0 12px;color:#374151">Billed to <b>billing@acme.example</b> (catch-all alias).</p><table style="width:100%;border-collapse:collapse;font-size:14px"><tr><td style="padding:6px 0;border-top:1px solid #e5e7eb">Workers Paid + Durable Objects</td><td style="padding:6px 0;border-top:1px solid #e5e7eb;text-align:right">$5.00</td></tr><tr><td style="padding:6px 0;border-top:1px solid #e5e7eb">Email Routing + D1 + R2</td><td style="padding:6px 0;border-top:1px solid #e5e7eb;text-align:right">$0.00</td></tr><tr><td style="padding:8px 0;border-top:2px solid #111827;font-weight:700">Total</td><td style="padding:8px 0;border-top:2px solid #111827;text-align:right;font-weight:700">$5.00</td></tr></table></div>`,
          auth: okAuth("cf-receipts.example"),
        },
      ],
    });

    seedThread({
      id: "t_train",
      subject: "E-ticket: Leeds to York — Coach C, Seat 42",
      folder: "inbox",
      to_address: "travel@acme.example",
      unread: false,
      labels: ["l_travel"],
      messages: [
        {
          id: "m_train_1",
          from: { name: "Northern Rail", email: "tickets@rail.example" },
          to: [{ name: "", email: "travel@acme.example" }],
          date: now - 4 * DAY,
          text: "Your e-ticket is confirmed.\n\nDeparture: Leeds 09:14 -> York 09:38\nReservation: Coach C, Seat 42 (Window, table)\nReference: NR-8841-K",
          auth: okAuth("rail.example"),
        },
      ],
    });

    // ---- REPLY LATER (2 threads) ----
    seedThread({
      id: "t_quote",
      subject: "Studio refit quote — confirm by Thursday",
      folder: "inbox",
      to_address: "alex@acme.example",
      unread: false,
      starred: true,
      reply_later: true,
      labels: ["l_finance"],
      messages: [
        {
          id: "m_quote_1",
          from: { name: "Ines Duarte", email: "ines@duarte.example" },
          to: [{ name: "Alex Rivera", email: "alex@acme.example" }],
          date: now - 36 * HOUR,
          text: "Hi Alex,\n\nWe updated the acoustic panels and oak desk options on the studio quote. Could you confirm which finish you prefer by Thursday so we hold the millwork slot?\n\nBest,\nInes",
          auth: okAuth("duarte.example"),
        },
      ],
    });

    seedThread({
      id: "t_podcast",
      subject: "Guest invite: self-hosting email on Workers",
      folder: "inbox",
      to_address: "press@acme.example",
      unread: false,
      reply_later: true,
      labels: ["l_product"],
      messages: [
        {
          id: "m_podcast_1",
          from: { name: "Liam Novak", email: "liam@edgecast.example" },
          to: [{ name: "", email: "press@acme.example" }],
          date: now - 52 * HOUR,
          text: "Hey Alex,\n\nLoved your writeup on replacing per-seat email SaaS with a single Cloudflare Worker. Would you join us on Edgecast next Tuesday to talk through DMARC-enforced screening, Hibernating Durable Objects, and zero-dep PWAs?\n\nCheers,\nLiam",
          auth: okAuth("edgecast.example"),
        },
      ],
    });

    // ---- SET ASIDE (1 thread) ----
    seedThread({
      id: "t_flight",
      subject: "Booking confirmation ZX49K — Copenhagen",
      folder: "inbox",
      to_address: "travel@acme.example",
      unread: false,
      set_aside: true,
      labels: ["l_travel"],
      messages: [
        {
          id: "m_flight_1",
          from: { name: "Nordic Air", email: "bookings@nordicair.example" },
          to: [{ name: "", email: "travel@acme.example" }],
          date: now - 3 * DAY,
          text: "Booking reference: ZX49K\nPassenger: Alex Rivera\nFlight: NA 412 · Departs 10:25 · Terminal 2\nCheck-in opens 24 hours before departure.",
          auth: okAuth("nordicair.example"),
        },
      ],
    });

    // ---- SNOOZED (1 thread) ----
    seedThread({
      id: "t_domain",
      subject: "Renewal reminder: acme.example renews next month",
      folder: "inbox",
      to_address: "ops@acme.example",
      unread: false,
      snoozed_until: now + 26 * HOUR,
      labels: ["l_finance"],
      messages: [
        {
          id: "m_domain_1",
          from: { name: "Registrar Alerts", email: "renewals@domains.example" },
          to: [{ name: "", email: "ops@acme.example" }],
          date: now - 5 * DAY,
          text: "Auto-renew is enabled for acme.example ($10.44/yr at wholesale). No action required unless you want to switch cards.",
          auth: okAuth("domains.example"),
        },
      ],
    });

    // ---- ARCHIVE (2 threads) ----
    seedThread({
      id: "t_dmarc",
      subject: "DMARC & DKIM checks green on acme.example",
      folder: "archive",
      to_address: "ops@acme.example",
      unread: false,
      labels: ["l_product"],
      messages: [
        {
          id: "m_dmarc_1",
          from: { name: "Priya Nair", email: "priya@nair.example" },
          to: [{ name: "", email: "ops@acme.example" }],
          date: now - 6 * DAY,
          text: "Verified SPF, DKIM (cf2024-1), and DMARC p=reject on acme.example. Catch-all routing to the Worker is live.",
          auth: okAuth("nair.example"),
        },
      ],
    });

    seedThread({
      id: "t_rust",
      subject: "This Week in Rust 612",
      folder: "archive",
      to_address: "newsletters@acme.example",
      unread: false,
      labels: ["l_product"],
      messages: [
        {
          id: "m_rust_1",
          from: { name: "Rust Weekly", email: "digest@rustweekly.example" },
          to: [{ name: "", email: "newsletters@acme.example" }],
          date: now - 7 * DAY,
          text: "Highlights this week: zero-copy parsing notes, GTK4 list virtualization benchmarks, and Cargo resolver updates.",
          auth: okAuth("rustweekly.example"),
        },
      ],
    });

    // ---- DRAFTS (1 inline reply draft + 1 standalone draft) ----
    draftsMap.set("d_reply_roadmap", {
      id: "d_reply_roadmap",
      from: "Alex Rivera <alex@acme.example>",
      to: [{ name: "Sam Okafor", email: "sam@okafor.example" }],
      cc: [],
      bcc: [],
      subject: "Re: Q3 roadmap notes & book club pick",
      text: "Count me in for both — I'll bring the Worker cold-start numbers (12ms p95) and a second copy of The Overstory.",
      reply_to_message_id: "m_roadmap_1",
      thread_id: "t_roadmap",
      updated_at: now - 90 * MIN,
      send_at: null,
      send_error: null,
      attachments: [],
    });

    draftsMap.set("d_cabin", {
      id: "d_cabin",
      from: "Alex Rivera <alex@acme.example>",
      to: [{ name: "Maya Chen", email: "maya@chen.example" }],
      cc: [],
      bcc: [],
      subject: "Weekend cabin checklist",
      text: "Headlamp, coffee beans, waterproof shell, and the trail map Sam sent.",
      reply_to_message_id: null,
      thread_id: null,
      updated_at: now - 4 * HOUR,
      send_at: null,
      send_error: null,
      attachments: [],
    });
  }

  seedAll();

  // ---------- derived views & helpers ----------

  /** @param {any} t @param {number} at */
  const isSnoozed = (t, at) => t.snoozed_until != null && t.snoozed_until > at && !t.unread;

  /** @param {any} t @param {number} at */
  const sortAt = (t, at) => Math.max(t.last_at, t.snoozed_until != null && t.snoozed_until <= at ? t.snoozed_until : 0);

  /** @param {string} tid */
  function threadHasDraft(tid) {
    for (const d of draftsMap.values()) {
      if (d.send_at == null && d.thread_id === tid) return true;
    }
    return false;
  }

  /** @param {string} tid */
  function labelsForThread(tid) {
    const ids = threadLabels.get(tid);
    if (!ids || !ids.size) return [];
    const out = [];
    for (const id of ids) {
      const l = labelsMap.get(id);
      if (l) out.push({ id: l.id, name: l.name, color: l.color });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  /** @param {any} t @param {boolean} [pile] */
  function summarizeThread(t, pile = false) {
    const base = {
      id: t.id,
      subject: t.subject,
      folder: t.folder,
      snippet: t.snippet,
      from: t.from,
      to_address: t.to_address,
      message_count: t.message_count,
      unread: t.unread,
      has_attachments: t.has_attachments,
      last_at: t.last_at,
      starred: t.starred,
      has_draft: threadHasDraft(t.id),
      labels: labelsForThread(t.id),
    };
    if (!pile) return base;
    return {
      ...base,
      reply_later: t.reply_later,
      set_aside: t.set_aside,
      snoozed_until: t.snoozed_until,
      sort_at: sortAt(t, clock()),
    };
  }

  /** @param {string} tid */
  function messagesOf(tid) {
    return [...messagesMap.values()].filter((m) => m.thread_id === tid).sort((a, b) => a.date - b.date);
  }

  /** @param {string} address */
  function replyNotesFor(address) {
    const addr = norm(address);
    const exact = MAILBOXES.find((b) => b.email === addr);
    if (exact) return exact.reply_notes;
    const at = addr.lastIndexOf("@");
    if (at > 0) {
      const wild = MAILBOXES.find((b) => b.email === `*@${addr.slice(at + 1)}`);
      if (wild) return wild.reply_notes;
    }
    return "";
  }

  /** @param {string} [asked] */
  function resolveFrom(asked) {
    if (!asked || !asked.trim()) return { name: MAILBOXES[0].name, email: MAILBOXES[0].email };
    const parsed = parseAddresses(asked)[0];
    if (!parsed || !isConcreteEmail(parsed.email)) return null;
    const exact = MAILBOXES.find((b) => b.email === parsed.email);
    if (exact) return { name: parsed.name || exact.name, email: exact.email };
    const domain = parsed.email.slice(parsed.email.lastIndexOf("@") + 1);
    const wild = MAILBOXES.find((b) => b.email === `*@${domain}`);
    if (wild) return { name: parsed.name || wild.name, email: parsed.email };
    return null;
  }

  function listScreener() {
    /** @type {Map<string, {email: string, name: string, thread_count: number, last_at: number, last_thread_id: string, last_subject: string}>} */
    const grouped = new Map();
    for (const t of threadsMap.values()) {
      if (t.folder !== "screener") continue;
      const email = t.sender_email;
      const sender = senders.get(email);
      if (sender?.status === "blocked") continue;
      const prev = grouped.get(email);
      if (!prev) {
        grouped.set(email, {
          email,
          name: sender?.name ?? t.from.name ?? "",
          thread_count: 1,
          last_at: t.last_at,
          last_thread_id: t.id,
          last_subject: t.subject,
        });
      } else {
        prev.thread_count++;
        if (t.last_at > prev.last_at) {
          prev.last_at = t.last_at;
          prev.last_thread_id = t.id;
          prev.last_subject = t.subject;
        }
      }
    }
    return [...grouped.values()].sort((a, b) => b.last_at - a.last_at);
  }

  function listLabels() {
    const out = [];
    for (const l of labelsMap.values()) {
      let threads = 0;
      let unread = 0;
      for (const [tid, set] of threadLabels.entries()) {
        if (!set.has(l.id)) continue;
        const t = threadsMap.get(tid);
        if (!t || t.folder === "blocked") continue;
        threads++;
        if (t.unread) unread++;
      }
      out.push({ id: l.id, name: l.name, color: l.color, threads, unread });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  function getCounts() {
    const at = clock();
    let inbox_unread = 0;
    let reply_later = 0;
    let set_aside = 0;
    let snoozed = 0;
    for (const t of threadsMap.values()) {
      if (t.folder === "blocked") continue;
      const sn = isSnoozed(t, at);
      if (t.folder === "inbox" && t.unread && !t.reply_later && !t.set_aside && !sn) inbox_unread++;
      if (t.reply_later) reply_later++;
      if (t.set_aside) set_aside++;
      if (sn) snoozed++;
    }
    return {
      inbox_unread,
      reply_later,
      set_aside,
      snoozed,
      screener: listScreener().length,
      drafts: draftsMap.size,
    };
  }

  /** @param {"inbox"|"reply_later"|"set_aside"|"snoozed"} view @param {number} before @param {number} limit */
  function listPile(view, before, limit) {
    const at = clock();
    const list = [...threadsMap.values()]
      .filter((t) => {
        if (t.folder === "blocked") return false;
        const sn = isSnoozed(t, at);
        if (view === "inbox") return t.folder === "inbox" && !t.reply_later && !t.set_aside && !sn;
        if (view === "reply_later") return t.reply_later;
        if (view === "set_aside") return t.set_aside;
        return sn;
      })
      .filter((t) => sortAt(t, at) < before)
      .sort((a, b) => (view === "snoozed" ? (a.snoozed_until ?? 0) - (b.snoozed_until ?? 0) : sortAt(b, at) - sortAt(a, at)))
      .slice(0, limit);
    return list.map((t) => summarizeThread(t, true));
  }

  /** @param {string} key */
  function findLabel(key) {
    const k = key.trim();
    const low = k.toLowerCase();
    for (const l of labelsMap.values()) {
      if (l.id === k || l.name.toLowerCase() === low) return l;
    }
    return null;
  }

  /** @param {any} d */
  function draftView(d) {
    return {
      id: d.id,
      from: d.from,
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      subject: d.subject,
      reply_to_message_id: d.thread_id && threadsMap.has(d.thread_id) ? d.reply_to_message_id : null,
      thread_id: d.thread_id && threadsMap.has(d.thread_id) ? d.thread_id : null,
      updated_at: d.updated_at,
      text: d.text,
      attachments: d.attachments,
    };
  }

  /** @param {URLSearchParams} params */
  function listDrafts(params) {
    const limit = Math.max(1, Math.min(Math.trunc(Number(params.get("limit"))) || 50, MAX_PAGE_LIMIT));
    const cursor = params.get("cursor") ?? "";
    const threadId = params.get("thread_id") ?? "";
    let list = [...draftsMap.values()].sort((a, b) => b.updated_at - a.updated_at || b.id.localeCompare(a.id));
    if (threadId) list = list.filter((d) => d.thread_id === threadId);
    if (cursor) {
      const dot = cursor.indexOf(".");
      if (dot > 0) {
        const ts = Number(cursor.slice(0, dot));
        const cid = cursor.slice(dot + 1);
        list = list.filter((d) => d.updated_at < ts || (d.updated_at === ts && d.id.localeCompare(cid) < 0));
      }
    }
    const page = list.slice(0, limit).map((d) => ({
      id: d.id,
      from: d.from,
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      subject: d.subject,
      reply_to_message_id: d.thread_id && threadsMap.has(d.thread_id) ? d.reply_to_message_id : null,
      thread_id: d.thread_id && threadsMap.has(d.thread_id) ? d.thread_id : null,
      updated_at: d.updated_at,
      snippet: makeSnippet(d.text),
      attachment_count: d.attachments.length,
    }));
    const next_cursor = list.length > limit ? `${page[limit - 1].updated_at}.${page[limit - 1].id}` : undefined;
    return { drafts: page, next_cursor };
  }

  /** @param {any} m @param {string} kind */
  function matchesAttachmentKind(m, kind) {
    const spec = /** @type {any} */ (ATTACHMENT_KINDS)[kind];
    if (!spec) return false;
    const files = m.attachments.filter((/** @type {any} */ a) => !a.inline);
    if (!files.length) return false;
    if (kind === "any") return true;
    return files.some((/** @type {any} */ a) => {
      const mt = norm(a.mime_type);
      const fn = norm(a.filename);
      return (
        spec.mime.some((/** @type {string} */ p) => (p.endsWith("/") ? mt.startsWith(p) : mt === p || mt.startsWith(p))) ||
        spec.ext.some((/** @type {string} */ e) => fn.endsWith(`.${e}`))
      );
    });
  }

  /** @param {URLSearchParams} params */
  function listThreads(params) {
    const folder = params.get("folder") ?? "inbox";
    const limit = Math.max(1, Math.min(Math.trunc(Number(params.get("limit"))) || 50, MAX_PAGE_LIMIT));
    const before = Number(params.get("before")) || Number.MAX_SAFE_INTEGER;
    const since = Number(params.get("since")) || 0;
    const unreadOnly = params.get("unread") === "1";
    const q = (params.get("q") ?? "").trim();
    const fromQ = norm(params.get("from") ?? "");
    const toQ = norm(params.get("to") ?? "");
    const subjectQ = norm(params.get("subject") ?? "");
    const exactQ = norm(params.get("exact") ?? "");
    const noneQ = norm(params.get("none") ?? "");
    const inQ = norm(params.get("in") ?? "");
    const attQ = norm(params.get("attachment") ?? "");
    const starredQ = params.get("starred") ?? "";
    const labelQ = (params.get("label") ?? "").trim();
    const dateSince = params.get("date_since") ? Number(params.get("date_since")) : null;
    const dateBefore = params.get("date_before") ? Number(params.get("date_before")) : null;

    const hasSearch = Boolean(
      q || fromQ || toQ || subjectQ || exactQ || noneQ || inQ || attQ || starredQ || labelQ || dateSince != null || dateBefore != null,
    );

    let list = [...threadsMap.values()];
    if (hasSearch) {
      list = list.filter((t) => {
        if (t.folder === "blocked") return false;
        if (inQ === "inbox" || inQ === "archive") {
          if (t.folder !== inQ) return false;
        }
        if (starredQ === "1" && !t.starred) return false;
        if (labelQ) {
          const target = findLabel(labelQ);
          if (!target || !threadLabels.get(t.id)?.has(target.id)) return false;
        }
        if (unreadOnly && !t.unread) return false;
        if (!(t.last_at < before && t.last_at > since)) return false;

        const msgs = messagesOf(t.id);
        return msgs.some((m) => {
          if (inQ === "sent" && !m.outgoing) return false;
          if (dateSince != null && !(m.date > dateSince)) return false;
          if (dateBefore != null && !(m.date < dateBefore)) return false;
          if (fromQ && !norm(`${m.from.name} ${m.from.email}`).includes(fromQ)) return false;
          if (toQ) {
            const rcpt = [...m.to, ...m.cc].map((a) => `${a.name} ${a.email}`).join(" ") + " " + t.to_address;
            if (!norm(rcpt).includes(toQ)) return false;
          }
          if (attQ && !matchesAttachmentKind(m, attQ)) return false;
          const hay = norm(`${m.subject} ${m.text} ${m.html ? stripHtml(m.html) : ""} ${m.from.name} ${m.from.email}`);
          if (subjectQ) {
            const subj = norm(m.subject);
            for (const w of subjectQ.split(/\s+/).filter(Boolean)) if (!subj.includes(w)) return false;
          }
          if (exactQ && !hay.includes(exactQ)) return false;
          if (q) {
            for (const w of norm(q).split(/\s+/).filter(Boolean)) if (!hay.includes(w)) return false;
          }
          if (noneQ) {
            for (const w of noneQ.split(/\s+/).filter(Boolean)) if (hay.includes(w)) return false;
          }
          return true;
        });
      });
      list.sort((a, b) => b.last_at - a.last_at);
      return { threads: list.slice(0, limit).map((t) => summarizeThread(t)) };
    }

    if (folder === "sent") {
      list = list
        .filter((t) => t.last_sent_at != null && t.last_sent_at < before && t.last_sent_at > since && (!unreadOnly || t.unread))
        .sort((a, b) => b.last_sent_at - a.last_sent_at)
        .slice(0, limit);
      return { threads: list.map((t) => ({ ...summarizeThread(t), last_at: t.last_sent_at })) };
    }

    if (folder === "all" || ["inbox", "archive", "screener", "blocked"].includes(folder)) {
      list = list
        .filter((t) => (folder === "all" ? t.folder !== "blocked" : t.folder === folder))
        .filter((t) => t.last_at < before && t.last_at > since && (!unreadOnly || t.unread))
        .sort((a, b) => b.last_at - a.last_at)
        .slice(0, limit);
      return { threads: list.map((t) => summarizeThread(t)) };
    }

    return null;
  }

  /** @param {string} draftId */
  function commitDraftSend(draftId) {
    const d = draftsMap.get(draftId);
    if (!d) return false;
    const from = resolveFrom(d.from) ?? { name: MAILBOXES[0].name, email: MAILBOXES[0].email };
    const sentAt = clock();
    const subject = d.subject.trim() || "(no subject)";
    const text = d.text ?? "";
    const html = textToHtml(text);
    const orig = d.reply_to_message_id ? messagesMap.get(d.reply_to_message_id) : null;
    const tid = orig && threadsMap.has(orig.thread_id) ? orig.thread_id : nextId("t");
    const mid = nextId("m");
    const msg = {
      id: mid,
      thread_id: tid,
      outgoing: true,
      from,
      to: d.to,
      cc: d.cc,
      reply_to: [],
      subject,
      date: sentAt,
      text,
      html,
      message_id: `<${mid}@acme.example>`,
      auth: null,
      attachments: d.attachments,
      local: true,
    };
    messagesMap.set(mid, msg);

    const existing = threadsMap.get(tid);
    if (existing) {
      existing.message_count++;
      existing.last_at = sentAt;
      existing.last_sent_at = sentAt;
      existing.snippet = makeSnippet(text);
      existing.unread = false;
      existing.has_attachments = existing.has_attachments || d.attachments.length > 0;
    } else {
      const firstRcpt = d.to[0] ?? d.cc[0] ?? d.bcc[0] ?? from;
      threadsMap.set(tid, {
        id: tid,
        subject,
        folder: "archive",
        snippet: makeSnippet(text),
        from: firstRcpt,
        sender_email: norm(firstRcpt.email),
        to_address: from.email,
        message_count: 1,
        unread: false,
        has_attachments: d.attachments.length > 0,
        last_at: sentAt,
        last_sent_at: sentAt,
        starred: false,
        reply_later: false,
        set_aside: false,
        snoozed_until: null,
      });
    }

    // Approve any non-own recipient that was still waiting in Screener.
    for (const r of [...d.to, ...d.cc, ...d.bcc]) {
      const re = norm(r.email);
      if (MAILBOXES.some((b) => b.email === re || (isCatchAll(b.email) && re.endsWith(b.email.slice(1))))) continue;
      senders.set(re, { email: re, name: r.name || senders.get(re)?.name || "", status: "approved", decided_at: sentAt });
      for (const t of threadsMap.values()) {
        if (t.sender_email === re && (t.folder === "screener" || t.folder === "blocked")) t.folder = "inbox";
      }
    }

    draftsMap.delete(draftId);
    return true;
  }

  function flushDueSends() {
    const at = clock();
    for (const d of [...draftsMap.values()]) {
      if (d.send_at && d.send_at > 0 && d.send_at <= at) commitDraftSend(d.id);
    }
  }

  /** @param {any} m @param {string|null} tz */
  function quoteForwardMessage(m, tz) {
    const d = new Date(m.date);
    const zone = tz ?? "UTC";
    let day = "";
    let time = "";
    try {
      day = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(d);
      time = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(d);
    } catch {
      day = d.toUTCString();
    }
    const person = (/** @type {{name?: string, email: string}} */ a) => (a.name ? `${a.name} <${a.email}>` : `<${a.email}>`);
    const lines = [
      "---------- Forwarded message ---------",
      `From: ${person(m.from)}`,
      `Date: ${day}${time ? ` at ${time}` : ""}${tz ? "" : " UTC"}`,
      `Subject: ${m.subject}`,
    ];
    if (m.to?.length) lines.push(`To: ${m.to.map(person).join(", ")}`);
    if (m.cc?.length) lines.push(`Cc: ${m.cc.map(person).join(", ")}`);
    return `${lines.join("\n")}\n\n${String(m.text ?? "").trimEnd()}\n`;
  }

  /**
   * Handles a Cloudmail Web API request against this demo engine instance.
   * @param {string} method
   * @param {string} pathWithQuery
   * @param {any} [body]
   * @returns {{status: number, data?: any, error?: string}}
   */
  function handle(method, pathWithQuery, body) {
    flushDueSends();
    const u = new URL(pathWithQuery, "https://demo.invalid");
    const path = u.pathname;
    const params = u.searchParams;
    const M = method.toUpperCase();
    /** @type {RegExpMatchArray | null} */
    let m;

    if (path === "/health") return { status: 200, data: { ok: true, demo: true } };
    if (M === "POST" && path === "/auth/logout") return { status: 200, data: { ok: true } };

    if (/^\/api\/(connect|machines|users|web\/(logins|signin))(\/|$)/.test(path)) {
      return { status: 403, error: "this is done with the cloudmail command, not in the browser" };
    }

    if (M === "GET" && path === "/api/web/session") {
      return { status: 200, data: { user: USER, signed_in_with: "demo", email: MAILBOXES[0].email } };
    }

    if (M === "GET" && path === "/api/identities") {
      const ids = MAILBOXES.map(({ name, email }) => ({ name, email }));
      return { status: 200, data: { identities: ids, default: ids[0] } };
    }

    if (M === "GET" && path === "/api/mailboxes") {
      return { status: 200, data: { mailboxes: MAILBOXES.map((b) => ({ ...b })) } };
    }

    if (M === "GET" && path === "/api/views") {
      return { status: 200, data: { counts: getCounts() } };
    }

    if (M === "GET" && (m = path.match(/^\/api\/views\/(\w+)$/))) {
      const view = m[1];
      if (!["inbox", "reply_later", "set_aside", "snoozed"].includes(view)) {
        return { status: 404, error: "view must be one of: inbox, reply_later, set_aside, snoozed" };
      }
      const limit = Math.max(1, Math.min(Math.trunc(Number(params.get("limit"))) || 50, MAX_PAGE_LIMIT));
      const before = Number(params.get("before")) || Number.MAX_SAFE_INTEGER;
      return { status: 200, data: { view, threads: listPile(/** @type {any} */ (view), before, limit) } };
    }

    if (M === "GET" && path === "/api/web/boot") {
      const view = params.get("view") ?? "inbox";
      const label = params.get("label") ?? "";
      const limit = Math.max(1, Math.min(Math.trunc(Number(params.get("limit"))) || 50, MAX_PAGE_LIMIT));
      /** @type {Record<string, any>} */
      const out = {
        user: USER,
        identities: MAILBOXES.map(({ name, email }) => ({ name, email })),
        shared_mailboxes: [],
        counts: getCounts(),
        labels: listLabels(),
        view,
      };
      if (["inbox", "reply_later", "set_aside", "snoozed"].includes(view)) {
        out.threads = listPile(/** @type {any} */ (view), Number.MAX_SAFE_INTEGER, limit);
      } else if (view === "screener") {
        out.senders = listScreener();
      } else if (view === "drafts") {
        Object.assign(out, listDrafts(new URLSearchParams({ limit: String(limit) })));
      } else if (view === "sent") {
        out.threads = listThreads(new URLSearchParams({ folder: "sent", limit: String(limit) }))?.threads ?? [];
      } else if (view === "archive") {
        out.threads = listThreads(new URLSearchParams({ folder: "archive", limit: String(limit) }))?.threads ?? [];
      } else if (view === "starred") {
        out.threads = listThreads(new URLSearchParams({ starred: "1", limit: String(limit) }))?.threads ?? [];
      } else if (view === "label" && label) {
        out.threads = listThreads(new URLSearchParams({ label, limit: String(limit) }))?.threads ?? [];
      }
      return { status: 200, data: out };
    }

    if (M === "GET" && path === "/api/contacts") {
      const q = norm(params.get("q") ?? "");
      const limit = Math.max(1, Math.min(Math.trunc(Number(params.get("limit"))) || 15, 50));
      const own = new Set(MAILBOXES.filter((b) => !isCatchAll(b.email)).map((b) => b.email));
      const blocked = new Set([...senders.values()].filter((s) => s.status === "blocked").map((s) => s.email));
      /** @type {Map<string, {email: string, name: string}>} */
      const byEmail = new Map();
      const add = (/** @type {string} */ rawEmail, /** @type {string} */ rawName) => {
        const email = norm(rawEmail);
        if (!email || !isConcreteEmail(email) || own.has(email) || blocked.has(email)) return;
        const name = String(rawName ?? "").trim();
        const prev = byEmail.get(email);
        if (!prev || (!prev.name && name)) byEmail.set(email, { email, name });
      };
      for (const s of senders.values()) if (s.status === "approved") add(s.email, s.name);
      for (const msg of messagesMap.values()) {
        const t = threadsMap.get(msg.thread_id);
        if (t?.folder === "blocked") continue;
        add(msg.from.email, msg.from.name);
        for (const a of [...msg.to, ...msg.cc]) add(a.email, a.name);
      }
      const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
      const contacts = [...byEmail.values()]
        .filter((c) => {
          if (!tokens.length) return true;
          const hay = `${c.name.toLowerCase()} ${c.email}`;
          return tokens.every((tok) => hay.includes(tok));
        })
        .slice(0, limit);
      return { status: 200, data: { contacts } };
    }

    if (M === "GET" && (m = path.match(/^\/api\/threads\/([\w-]+)\/collab$/))) {
      if (!threadsMap.has(m[1])) return { status: 404, error: "not found" };
      return { status: 200, data: { shared: false } };
    }

    if (M === "GET" && (m = path.match(/^\/api\/messages\/([\w-]+)\/invite$/))) {
      if (!messagesMap.has(m[1])) return { status: 404, error: "not found" };
      return { status: 200, data: { invite: null } };
    }

    if (M === "GET" && path === "/api/push/key") return { status: 200, data: { public_key: "" } };
    if (path === "/api/push/subscriptions") {
      if (M === "GET") return { status: 200, data: { subscriptions: [] } };
      if (M === "POST" || M === "DELETE") return { status: 200, data: { ok: true } };
    }
    if (M === "DELETE" && /^\/api\/push\/subscriptions\/[^/]+$/.test(path)) return { status: 200, data: { ok: true } };

    if (M === "GET" && path === "/api/web/passkeys") return { status: 200, data: { passkeys: [] } };
    if (M === "DELETE" && /^\/api\/web\/passkeys\/[\w-]+$/.test(path)) return { status: 200, data: { ok: true } };
    if (path.startsWith("/auth/passkey/")) return { status: 400, error: "Passkeys aren't available in the demo." };
    if (path === "/api/import") {
      return M === "POST"
        ? { status: 400, error: "Mail import isn't available in the demo." }
        : { status: 405, error: "method not allowed" };
    }

    if (M === "GET" && path === "/api/screener") {
      return { status: 200, data: { senders: listScreener() } };
    }

    if (M === "POST" && (m = path.match(/^\/api\/senders\/([^/]+)$/))) {
      let email = "";
      try {
        email = norm(decodeURIComponent(m[1]));
      } catch {
        return { status: 400, error: "invalid email address" };
      }
      if (!email.includes("@")) return { status: 400, error: "invalid email address" };
      const status = body?.status;
      if (status !== "approved" && status !== "blocked") return { status: 400, error: "status must be approved or blocked" };
      const prev = senders.get(email);
      senders.set(email, { email, name: prev?.name ?? "", status, decided_at: clock() });
      let moved = 0;
      for (const t of threadsMap.values()) {
        if (t.sender_email !== email) continue;
        if (status === "approved" && (t.folder === "screener" || t.folder === "blocked")) {
          if (t.folder === "blocked") t.unread = true;
          t.folder = "inbox";
          moved++;
        } else if (status === "blocked" && t.folder !== "blocked") {
          t.folder = "blocked";
          moved++;
        }
      }
      return { status: 200, data: { ok: true, moved } };
    }

    if (M === "GET" && path === "/api/threads") {
      const res = listThreads(params);
      if (!res) return { status: 400, error: "unknown folder" };
      return { status: 200, data: res };
    }

    if ((m = path.match(/^\/api\/threads\/([\w-]+)$/))) {
      const id = m[1];
      const t = threadsMap.get(id);
      if (!t) return { status: 404, error: "not found" };
      if (M === "GET") {
        const wantState = params.get("state") === "1";
        const msgs = messagesOf(id);
        const tdrafts = [...draftsMap.values()]
          .filter((d) => d.send_at == null && d.thread_id === id)
          .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id))
          .map(draftView);
        return {
          status: 200,
          data: {
            thread: summarizeThread(t),
            messages: msgs,
            drafts: tdrafts,
            reply_notes: replyNotesFor(t.to_address),
            ...(wantState ? { state: { reply_later: t.reply_later, set_aside: t.set_aside, snoozed_until: t.snoozed_until } } : {}),
          },
        };
      }
      if (M === "DELETE") {
        threadsMap.delete(id);
        threadLabels.delete(id);
        for (const msg of [...messagesMap.values()]) {
          if (msg.thread_id === id) messagesMap.delete(msg.id);
        }
        for (const d of draftsMap.values()) {
          if (d.thread_id === id) {
            d.thread_id = null;
            d.reply_to_message_id = null;
          }
        }
        return { status: 200, data: { ok: true } };
      }
    }

    if (M === "GET" && (m = path.match(/^\/api\/threads\/([\w-]+)\/state$/))) {
      const t = threadsMap.get(m[1]);
      if (!t) return { status: 404, error: "not found" };
      return { status: 200, data: { reply_later: t.reply_later, set_aside: t.set_aside, snoozed_until: t.snoozed_until } };
    }

    if (M === "POST" && (m = path.match(/^\/api\/threads\/([\w-]+)\/move$/))) {
      const t = threadsMap.get(m[1]);
      if (!t) return { status: 404, error: "not found" };
      const folder = body?.folder;
      if (folder !== "inbox" && folder !== "archive") return { status: 400, error: "folder must be inbox or archive" };
      if (t.folder !== "inbox" && t.folder !== "archive") {
        return { status: 409, error: `this thread is in ${t.folder}; approve or block its sender instead` };
      }
      t.folder = folder;
      return { status: 200, data: { ok: true } };
    }

    if (M === "POST" && (m = path.match(/^\/api\/threads\/([\w-]+)\/read$/))) {
      const t = threadsMap.get(m[1]);
      if (!t) return { status: 404, error: "not found" };
      t.unread = Boolean(body?.unread);
      return { status: 200, data: { ok: true } };
    }

    if (M === "POST" && (m = path.match(/^\/api\/threads\/([\w-]+)\/star$/))) {
      const t = threadsMap.get(m[1]);
      if (!t) return { status: 404, error: "not found" };
      if (typeof body?.starred !== "boolean") return { status: 400, error: "starred must be true or false" };
      t.starred = body.starred;
      return { status: 200, data: { ok: true, starred: t.starred } };
    }

    if (M === "POST" && (m = path.match(/^\/api\/threads\/([\w-]+)\/(later|aside|snooze)$/))) {
      const t = threadsMap.get(m[1]);
      if (!t) return { status: 404, error: "not found" };
      if (m[2] === "snooze") {
        const until = body?.until ?? null;
        if (until === null) {
          t.snoozed_until = null;
          return { status: 200, data: { ok: true } };
        }
        if (typeof until !== "number" || !Number.isFinite(until) || until <= clock()) {
          return { status: 400, error: "until must be a time in the future (Unix ms), or null" };
        }
        t.snoozed_until = Math.trunc(until);
        t.unread = false;
        return { status: 200, data: { ok: true } };
      }
      if (typeof body?.on !== "boolean") return { status: 400, error: "on must be true or false" };
      if (m[2] === "later") t.reply_later = body.on;
      else t.set_aside = body.on;
      return { status: 200, data: { ok: true } };
    }

    if (M === "POST" && (m = path.match(/^\/api\/threads\/([\w-]+)\/labels$/))) {
      const t = threadsMap.get(m[1]);
      if (!t) return { status: 404, error: "not found" };
      const addRaw = body?.add ?? [];
      const removeRaw = body?.remove ?? [];
      if (!Array.isArray(addRaw) || !Array.isArray(removeRaw)) return { status: 400, error: "add and remove must be arrays" };
      const add = [];
      const remove = [];
      for (const key of addRaw) {
        const l = findLabel(String(key));
        if (!l) return { status: 404, error: `no label ${JSON.stringify(key)}` };
        add.push(l.id);
      }
      for (const key of removeRaw) {
        const l = findLabel(String(key));
        if (!l) return { status: 404, error: `no label ${JSON.stringify(key)}` };
        remove.push(l.id);
      }
      let set = threadLabels.get(t.id);
      if (!set) {
        set = new Set();
        threadLabels.set(t.id, set);
      }
      for (const lid of add) set.add(lid);
      for (const lid of remove) set.delete(lid);
      return { status: 200, data: { ok: true, labels: labelsForThread(t.id) } };
    }

    if (path === "/api/labels") {
      if (M === "GET") return { status: 200, data: { labels: listLabels() } };
      if (M !== "POST") return { status: 405, error: "method not allowed" };
      const name = typeof body?.name === "string" ? body.name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim() : "";
      if (!name) return { status: 400, error: "name must not be empty" };
      if (findLabel(name)) return { status: 409, error: `there is already a label named ${name}` };
      const rawColor = body?.color;
      const color = rawColor === undefined ? LABEL_COLORS[labelsMap.size % LABEL_COLORS.length] : norm(rawColor);
      if (!COLOR_RE.test(color)) return { status: 400, error: "color must be #rrggbb" };
      const label = { id: nextId("l"), name, color };
      labelsMap.set(label.id, label);
      return { status: 200, data: { ok: true, label } };
    }

    if ((m = path.match(/^\/api\/labels\/([^/]+)$/))) {
      let key = "";
      try {
        key = decodeURIComponent(m[1]);
      } catch {
        return { status: 404, error: "not found" };
      }
      const label = findLabel(key);
      if (!label) return { status: 404, error: "no such label" };
      if (M === "GET") return { status: 200, data: { label } };
      if (M === "DELETE") {
        labelsMap.delete(label.id);
        for (const set of threadLabels.values()) set.delete(label.id);
        return { status: 200, data: { ok: true } };
      }
      if (M !== "PATCH") return { status: 405, error: "method not allowed" };
      if (body?.name !== undefined) {
        const name = typeof body.name === "string" ? body.name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim() : "";
        if (!name) return { status: 400, error: "name must not be empty" };
        const clash = findLabel(name);
        if (clash && clash.id !== label.id) return { status: 409, error: `there is already a label named ${name}` };
        label.name = name;
      }
      if (body?.color !== undefined) {
        const color = norm(body.color);
        if (!COLOR_RE.test(color)) return { status: 400, error: "color must be #rrggbb" };
        label.color = color;
      }
      return { status: 200, data: { ok: true, label } };
    }

    if (path === "/api/drafts") {
      if (M === "GET") return { status: 200, data: listDrafts(params) };
      if (M !== "POST") return { status: 405, error: "method not allowed" };
      const fromStr = typeof body?.from === "string" ? body.from.trim() : "";
      if (fromStr && !resolveFrom(fromStr)) return { status: 400, error: "from must be one of your mailboxes" };

      // Forwarding a message or thread creates a pre-populated draft with attachments.
      if (body?.forward_message_id || body?.forward_thread_id) {
        const msgs = body.forward_message_id
          ? [messagesMap.get(String(body.forward_message_id))].filter(Boolean)
          : messagesOf(String(body.forward_thread_id));
        if (!msgs.length) return { status: 404, error: "not found" };
        const tz = typeof body.time_zone === "string" ? body.time_zone : null;
        const last = msgs[msgs.length - 1];
        const subj = /^fwd?:/i.test(last.subject) ? last.subject : `Fwd: ${last.subject}`;
        const text = `\n\n${msgs.map((msg) => quoteForwardMessage(msg, tz)).join("\n")}`;
        const files = msgs.flatMap((msg) => msg.attachments.filter((/** @type {any} */ a) => !a.inline));
        const draft = {
          id: nextId("d"),
          from: fromStr,
          to: parseAddresses(body?.to),
          cc: parseAddresses(body?.cc),
          bcc: parseAddresses(body?.bcc),
          subject: typeof body?.subject === "string" ? body.subject : subj,
          text,
          reply_to_message_id: null,
          thread_id: null,
          updated_at: clock(),
          send_at: null,
          send_error: null,
          attachments: files,
        };
        draftsMap.set(draft.id, draft);
        return { status: 200, data: { ok: true, draft: draftView(draft) } };
      }

      let replyToId = typeof body?.reply_to_message_id === "string" && body.reply_to_message_id ? body.reply_to_message_id : null;
      let threadId = null;
      if (replyToId) {
        const orig = messagesMap.get(replyToId);
        if (!orig) return { status: 404, error: "reply_to_message_id not found" };
        threadId = orig.thread_id;
      }
      const newFiles = [];
      for (const a of Array.isArray(body?.attachments) ? body.attachments : []) {
        if (!a?.filename || typeof a.content !== "string") continue;
        const bytes = base64ToBytes(a.content);
        const type = MIME_RE.test(norm(a.mime_type)) ? norm(a.mime_type) : "application/octet-stream";
        const att = { id: nextId("da"), filename: String(a.filename).slice(0, 255), mime_type: type, size: bytes.byteLength, bytes, inline: false };
        attachmentsMap.set(att.id, att);
        newFiles.push({ id: att.id, filename: att.filename, mime_type: att.mime_type, size: att.size, inline: false });
      }
      const draft = {
        id: nextId("d"),
        from: fromStr,
        to: parseAddresses(body?.to),
        cc: parseAddresses(body?.cc),
        bcc: parseAddresses(body?.bcc),
        subject: typeof body?.subject === "string" ? body.subject : "",
        text: typeof body?.text === "string" ? body.text : "",
        reply_to_message_id: replyToId,
        thread_id: threadId,
        updated_at: clock(),
        send_at: null,
        send_error: null,
        attachments: newFiles,
      };
      draftsMap.set(draft.id, draft);
      return { status: 200, data: { ok: true, draft: draftView(draft) } };
    }

    if ((m = path.match(/^\/api\/drafts\/([\w-]+)$/))) {
      const d = draftsMap.get(m[1]);
      if (!d) return { status: 404, error: "draft not found" };
      if (M === "GET") return { status: 200, data: { draft: draftView(d) } };
      if (M === "DELETE") {
        draftsMap.delete(d.id);
        return { status: 200, data: { ok: true } };
      }
      if (M === "PATCH") {
        if (body?.from !== undefined) {
          const fromStr = String(body.from).trim();
          if (fromStr && !resolveFrom(fromStr)) return { status: 400, error: "from must be one of your mailboxes" };
          d.from = fromStr;
        }
        if (body?.to !== undefined) d.to = parseAddresses(body.to);
        if (body?.cc !== undefined) d.cc = parseAddresses(body.cc);
        if (body?.bcc !== undefined) d.bcc = parseAddresses(body.bcc);
        if (body?.subject !== undefined) d.subject = String(body.subject);
        if (body?.text !== undefined) d.text = String(body.text);
        if (Array.isArray(body?.keep_attachments)) {
          const keep = new Set(body.keep_attachments);
          d.attachments = d.attachments.filter((/** @type {any} */ f) => keep.has(f.id));
        }
        for (const a of Array.isArray(body?.attachments) ? body.attachments : []) {
          if (!a?.filename || typeof a.content !== "string") continue;
          const bytes = base64ToBytes(a.content);
          const type = MIME_RE.test(norm(a.mime_type)) ? norm(a.mime_type) : "application/octet-stream";
          const att = { id: nextId("da"), filename: String(a.filename).slice(0, 255), mime_type: type, size: bytes.byteLength, bytes, inline: false };
          attachmentsMap.set(att.id, att);
          d.attachments.push({ id: att.id, filename: att.filename, mime_type: att.mime_type, size: att.size, inline: false });
        }
        d.updated_at = clock();
        return { status: 200, data: { ok: true, draft: draftView(d) } };
      }
      return { status: 405, error: "method not allowed" };
    }

    if ((m = path.match(/^\/api\/drafts\/([\w-]+)\/schedule$/))) {
      const id = m[1];
      const d = draftsMap.get(id);
      if (M === "GET") {
        if (!d) return { status: 200, data: { state: "sent" } };
        const state = d.send_at && d.send_at > 0 ? "scheduled" : "draft";
        return { status: 200, data: { state, send_at: d.send_at, error: d.send_error } };
      }
      if (!d) return { status: 404, error: "draft not found" };
      if (M === "DELETE") {
        if (!d.send_at || d.send_at <= 0) return { status: 409, error: "too late: it is already being sent" };
        d.send_at = null;
        return { status: 200, data: { ok: true } };
      }
      if (M === "POST") {
        const delay = Number(body?.delay ?? 10);
        if (!Number.isFinite(delay) || delay < 0 || delay > MAX_SEND_DELAY_S) {
          return { status: 400, error: `delay must be 0 to ${MAX_SEND_DELAY_S} seconds` };
        }
        const at = clock() + Math.round(delay * 1000);
        d.send_at = at;
        if (delay === 0) commitDraftSend(id);
        return { status: 200, data: { ok: true, send_at: at } };
      }
      return { status: 405, error: "method not allowed" };
    }

    return { status: 404, error: "not found" };
  }

  return {
    handle,
    reset: () => seedAll(),
    flushDueSends,
    commitDraftSend,
    getMessage: (/** @type {string} */ id) => messagesMap.get(id) ?? null,
    getAttachment: (/** @type {string} */ id) => attachmentsMap.get(id) ?? null,
    getCoverPng,
    textToHtml,
  };
}
