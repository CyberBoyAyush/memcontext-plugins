import { emitKeypressEvents } from "node:readline";

export interface Choice {
  id: string;
  label: string;
  hint: string;
}

const ESC = "\u001b[";

/**
 * Checkbox picker for a TTY: ↑/↓ (or j/k) move, space toggles, a toggles all, enter confirms, esc/q cancels.
 * Every choice starts selected. Resolves with the chosen ids, or null when cancelled.
 */
export function selectMany(title: string, choices: Choice[], paint: { accent: (s: string) => string; dim: (s: string) => string; green: (s: string) => string }): Promise<string[] | null> {
  const input = process.stdin;
  const out = process.stdout;
  const picked = new Set(choices.map((c) => c.id));
  let cursor = 0;
  let drawn = 0;
  const width = Math.max(...choices.map((c) => c.label.length)) + 2;

  const render = () => {
    if (drawn) out.write(`${ESC}${drawn}A`);
    const lines = [
      `${title} ${paint.dim(`(${picked.size}/${choices.length} selected)`)}`,
      paint.dim("  ↑/↓ move · space select · a all/none · enter install · esc cancel"),
      "",
      ...choices.map((c, i) => {
        const here = i === cursor;
        const box = picked.has(c.id) ? paint.green("◉") : paint.dim("◯");
        const name = here ? paint.accent(c.label.padEnd(width)) : c.label.padEnd(width);
        return `${here ? paint.accent("›") : " "} ${box} ${name} ${paint.dim(c.hint)}`;
      }),
    ];
    for (const l of lines) out.write(`${ESC}2K${l}\n`);
    drawn = lines.length;
  };

  return new Promise((resolve) => {
    emitKeypressEvents(input);
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    out.write(`${ESC}?25l`);

    const finish = (result: string[] | null) => {
      input.off("keypress", onKey);
      input.setRawMode(wasRaw);
      input.pause();
      out.write(`${ESC}?25h`);
      resolve(result);
    };

    const onKey = (_s: string | undefined, key: { name?: string; ctrl?: boolean } | undefined) => {
      const name = key?.name;
      if ((key?.ctrl && name === "c") || name === "escape" || name === "q") return finish(null);
      if (name === "return" || name === "enter") return finish(choices.filter((c) => picked.has(c.id)).map((c) => c.id));
      if (name === "up" || name === "k") cursor = (cursor - 1 + choices.length) % choices.length;
      else if (name === "down" || name === "j") cursor = (cursor + 1) % choices.length;
      else if (name === "space") {
        const id = choices[cursor]?.id;
        if (id && picked.has(id)) picked.delete(id);
        else if (id) picked.add(id);
      } else if (name === "a") {
        if (picked.size === choices.length) picked.clear();
        else for (const c of choices) picked.add(c.id);
      }
      render();
    };

    input.on("keypress", onKey);
    render();
  });
}
