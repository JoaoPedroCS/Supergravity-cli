import fc from "fast-check";

export const PROPERTY_SEED = 0x5670_0700;
export const PROPERTY_RUNS = 200;

const C0_CONTROLS = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).concat("\u007f");
const C1_CONTROLS = Array.from({ length: 32 }, (_, i) => String.fromCharCode(0x80 + i));
const BIDI_AND_ZW = [
  "\u061c",
  "\u200b",
  "\u200c",
  "\u200e",
  "\u200f",
  "\u202a",
  "\u202b",
  "\u202c",
  "\u202d",
  "\u202e",
  "\u2060",
  "\u2066",
  "\u2069",
  "\ufeff",
];
const ASTRAL_SAMPLES = ["🚀", "𝌆", "🧪", "日本語", "café", "αβγ"];

const csi7Arb = fc
  .tuple(
    fc.stringMatching(/^[0-9;?]{0,6}$/),
    fc.constantFrom("m", "H", "J", "K", "A", "h", "l", "u", "~"),
  )
  .map(([params, fin]) => `\u001b[${params}${fin}`);

const csi8Arb = fc
  .tuple(
    fc.stringMatching(/^[0-9;?]{0,6}$/),
    fc.constantFrom("m", "H", "J", "K", "A", "h", "l"),
  )
  .map(([params, fin]) => `\u009b${params}${fin}`);

const oscArb = fc
  .tuple(
    fc.constantFrom("\u001b]", "\u009d"),
    fc.constantFrom("0", "2", "8", "52", "11", ""),
    fc.stringMatching(/^[a-zA-Z0-9:;./? -]{0,12}$/),
    fc.constantFrom("\u0007", "\u001b\\", "\u009c"),
  )
  .map(([intro, code, body, term]) => `${intro}${code};${body}${term}`);

const stringSeqArb = fc
  .tuple(
    fc.constantFrom("\u001bP", "\u001bX", "\u001b^", "\u001b_", "\u0090", "\u0098", "\u009e", "\u009f"),
    fc.stringMatching(/^[a-zA-Z0-9;: -]{0,10}$/),
    fc.constantFrom("\u001b\\", "\u009c"),
  )
  .map(([intro, body, term]) => `${intro}${body}${term}`);

const tokenArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 5, arbitrary: fc.stringMatching(/^[a-zA-Z0-9 .,;:!?/_()-]{1,12}$/) },
  { weight: 2, arbitrary: fc.constantFrom(...C0_CONTROLS) },
  { weight: 2, arbitrary: fc.constantFrom(...C1_CONTROLS) },
  { weight: 3, arbitrary: csi7Arb },
  { weight: 3, arbitrary: csi8Arb },
  { weight: 3, arbitrary: oscArb },
  { weight: 2, arbitrary: stringSeqArb },
  { weight: 2, arbitrary: fc.constantFrom(...BIDI_AND_ZW) },
  { weight: 2, arbitrary: fc.constantFrom(...ASTRAL_SAMPLES) },
  { weight: 1, arbitrary: fc.constantFrom("\u001b", "\u001b[", "\u009b", "\u001b]", "\u001bP") },
);

/** Arbitrary string mixing printable text, C0/C1 controls, 7/8-bit CSI/OSC/DCS/SOS/PM/APC, bidi/ZW, and astral chars. */
export const terminalTextArb: fc.Arbitrary<string> = fc
  .array(tokenArb, { minLength: 0, maxLength: 10 })
  .map((parts) => parts.join(""));

/** Split a generated string into 1..maxChunks pieces at arbitrary codepoint boundaries. */
export function splitIntoChunksArb(
  sourceArb: fc.Arbitrary<string> = terminalTextArb,
  maxChunks = 8,
): fc.Arbitrary<{ full: string; chunks: string[] }> {
  return fc
    .tuple(sourceArb, fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 0, maxLength: maxChunks - 1 }))
    .map(([full, ratios]) => {
      const chars = Array.from(full);
      if (chars.length <= 1 || ratios.length === 0) {
        return { full, chunks: [full] };
      }
      const cuts = Array.from(new Set(ratios.map((r) => Math.floor(r * chars.length))))
        .filter((i) => i > 0 && i < chars.length)
        .sort((a, b) => a - b);
      const chunks: string[] = [];
      let prev = 0;
      for (const cut of cuts) {
        chunks.push(chars.slice(prev, cut).join(""));
        prev = cut;
      }
      chunks.push(chars.slice(prev).join(""));
      return { full, chunks };
    });
}

/** Control character check: allows only `\n` and `\t` among C0/C1/DEL. */
export const FORBIDDEN_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** Markdown document generator that returns both the Markdown source and visible marker words to verify. */
export const markdownDocArb: fc.Arbitrary<{ markdown: string; words: string[]; width: number }> = fc
  .tuple(
    fc.integer({ min: 20, max: 160 }),
    fc.array(
      fc.oneof(
        fc.constant("heading" as const),
        fc.constant("paragraph" as const),
        fc.constant("bullet" as const),
        fc.constant("numbered" as const),
        fc.constant("fence" as const),
        fc.constant("table" as const),
        fc.constant("link" as const),
        fc.constant("inline" as const),
        fc.constant("escaped" as const),
      ),
      { minLength: 1, maxLength: 6 },
    ),
    fc.array(terminalTextArb, { minLength: 1, maxLength: 3 }),
  )
  .map(([width, kinds, noise]) => {
    const blocks: string[] = [];
    const words: string[] = [];
    let idx = 0;
    const nextWord = () => {
      const w = `tok${idx++}`;
      words.push(w);
      return w;
    };
    for (const kind of kinds) {
      switch (kind) {
        case "heading":
          blocks.push(`## ${nextWord()} ${nextWord()}`);
          break;
        case "paragraph":
          blocks.push(`${nextWord()} **${nextWord()}** *${nextWord()}*`);
          break;
        case "bullet":
          blocks.push(`- ${nextWord()}\n- ${nextWord()}`);
          break;
        case "numbered":
          blocks.push(`1. ${nextWord()}\n2. ${nextWord()}`);
          break;
        case "fence":
          // Fence headers may be truncated at narrow widths, so marker words go in the body.
          blocks.push(`\`\`\`typescript\nconst ${nextWord()} = "${nextWord()}";\n\`\`\``);
          break;
        case "table":
          blocks.push(`| ${nextWord()} | ${nextWord()} |\n| --- | --- |\n| ${nextWord()} | ${nextWord()} |`);
          break;
        case "link":
          blocks.push(`[${nextWord()}](https://example.com/${idx})`);
          break;
        case "inline":
          blocks.push(`See \`${nextWord()}\` and ~~${nextWord()}~~`);
          break;
        case "escaped":
          // Separate untrusted noise from the marker word with a newline so a trailing ESC doesn't swallow 't'.
          blocks.push(`${noise[idx % noise.length] ?? ""}\n${nextWord()}`);
          break;
      }
    }
    return { markdown: blocks.join("\n\n"), words, width };
  });
