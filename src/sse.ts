function normalizeSseLine(line: string): string {
  const carriageReturn = line.endsWith("\r") ? "\r" : "";
  const content = carriageReturn ? line.slice(0, -1) : line;
  const match = /^(\s*data:\s*)(.+)$/.exec(content);
  if (!match || match[2] === "[DONE]") return line;

  try {
    const data = JSON.parse(match[2]) as Record<string, unknown>;
    let changed = false;
    if (data.choices === null && data.usage && typeof data.usage === "object" && !Array.isArray(data.usage)) {
      data.choices = [];
      changed = true;
    }
    if (!Array.isArray(data.choices)) return line;
    for (const choice of data.choices) {
      if (!choice || typeof choice !== "object") continue;
      const delta = (choice as Record<string, unknown>).delta;
      if (!delta || typeof delta !== "object" || Array.isArray(delta)) continue;
      const record = delta as Record<string, unknown>;
      if (Array.isArray(record.tool_calls) && record.tool_calls.length === 0) {
        delete record.tool_calls;
        changed = true;
      } else if (Array.isArray(record.tool_calls)) {
        for (const call of record.tool_calls) {
          if (!call || typeof call !== "object" || Array.isArray(call)) continue;
          const tool = call as Record<string, unknown>;
          if (tool.type === "" && tool.function && typeof tool.function === "object") {
            tool.type = "function";
            changed = true;
          }
        }
      }
    }
    if (!changed) return line;
    return `${match[1]}${JSON.stringify(data)}${carriageReturn}`;
  } catch {
    return line;
  }
}

export function normalizeSseResponse(response: Response): Response {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    return response;
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          controller.enqueue(encoder.encode(`${normalizeSseLine(line)}\n`));
          newline = buffer.indexOf("\n");
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) controller.enqueue(encoder.encode(normalizeSseLine(buffer)));
      },
    }),
  );
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

