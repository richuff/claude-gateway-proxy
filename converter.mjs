import { Transform } from 'node:stream';

function stripCacheControlFromValue(value) {
  if (Array.isArray(value)) {
    return value.map(stripCacheControlFromValue);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'cache_control') continue;
      out[k] = stripCacheControlFromValue(v);
    }
    return out;
  }
  return value;
}

export function sanitizeAnthropicRequest(body, headers, opts = {}) {
  if (opts.stripBetas && headers) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'anthropic-beta') delete headers[key];
    }
  }
  if (!body || typeof body !== 'object') return body;
  let next = body;
  if (opts.stripCacheControl) {
    next = stripCacheControlFromValue(next);
  } else {
    next = { ...next };
  }
  if (opts.stripThinking) {
    delete next.thinking;
    delete next.output_config;
    delete next.context_management;
  }
  return next;
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function convertUserOrAssistantContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text });
    } else if (item.type === 'image' && item.source?.type === 'base64' && item.source.data) {
      const mime = item.source.media_type || 'image/png';
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${item.source.data}` },
      });
    }
  }
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts.length ? parts : '';
}

export function anthropicToOpenAI(body, targetModel) {
  const messages = [];

  if (body.system) {
    const sysText = extractTextContent(body.system);
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  for (const msg of body.messages || []) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const text = extractTextContent(msg.content);
      const toolCalls = msg.content
        .filter(b => b && b.type === 'tool_use')
        .map(b => ({
          id: b.id || `call_${Math.random().toString(36).slice(2, 10)}`,
          type: 'function',
          function: {
            name: b.name,
            arguments: typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {}),
          },
        }));
      const outMsg = { role: 'assistant', content: text || null };
      if (toolCalls.length) outMsg.tool_calls = toolCalls;
      messages.push(outMsg);
      continue;
    }

    if (msg.role === 'user' && Array.isArray(msg.content)) {
      const toolResults = msg.content.filter(b => b && b.type === 'tool_result');
      const otherBlocks = msg.content.filter(b => b && b.type !== 'tool_result');
      for (const tr of toolResults) {
        messages.push({
          role: 'tool',
          tool_call_id: tr.tool_use_id,
          content: typeof tr.content === 'string' ? tr.content : extractTextContent(tr.content) || JSON.stringify(tr.content ?? ''),
        });
      }
      if (otherBlocks.length) {
        messages.push({ role: 'user', content: convertUserOrAssistantContent(otherBlocks) });
      }
      continue;
    }

    messages.push({
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: convertUserOrAssistantContent(msg.content),
    });
  }

  const out = {
    model: targetModel,
    messages,
    stream: Boolean(body.stream),
  };
  if (Number.isFinite(body.max_tokens)) out.max_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  if (body.stream) out.stream_options = { include_usage: true };

  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    if (body.tool_choice.type === 'auto') out.tool_choice = 'auto';
    else if (body.tool_choice.type === 'any') out.tool_choice = 'required';
    else if (body.tool_choice.type === 'tool' && body.tool_choice.name) {
      out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    }
  }
  return out;
}

function mapFinishReason(reason) {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  return 'end_turn';
}

export function openAIToAnthropicResponse(openaiJson, originalModel) {
  const choice = openaiJson?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (typeof msg.content === 'string' && msg.content.length > 0) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let parsedInput = {};
      try {
        parsedInput = JSON.parse(tc.function?.arguments || '{}');
      } catch {
        parsedInput = { raw: tc.function?.arguments || '' };
      }
      content.push({
        type: 'tool_use',
        id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
        name: tc.function?.name || 'tool',
        input: parsedInput,
      });
    }
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  const usage = {
    input_tokens: openaiJson?.usage?.prompt_tokens ?? 0,
    output_tokens: openaiJson?.usage?.completion_tokens ?? 0,
  };

  return {
    id: openaiJson?.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: originalModel,
    content,
    stop_reason: mapFinishReason(choice.finish_reason),
    stop_sequence: null,
    usage,
  };
}

function formatSse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function createOpenAIToAnthropicStream(originalModel, onUsage) {
  let buffer = '';
  let started = false;
  let nextBlockIndex = 0;
  let textBlockIndex = -1;
  const toolBlocks = new Map(); // openai tool index -> { blockIndex, id, name }
  let stopReason = 'end_turn';
  let finalUsage = { input_tokens: 0, output_tokens: 0 };

  const ensureStart = push => {
    if (started) return;
    started = true;
    push(formatSse('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: originalModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }));
  };

  const closeTextBlock = push => {
    if (textBlockIndex >= 0) {
      push(formatSse('content_block_stop', { type: 'content_block_stop', index: textBlockIndex }));
      textBlockIndex = -1;
    }
  };

  const closeAllBlocks = push => {
    closeTextBlock(push);
    for (const tb of toolBlocks.values()) {
      if (!tb.closed) {
        tb.closed = true;
        push(formatSse('content_block_stop', { type: 'content_block_stop', index: tb.blockIndex }));
      }
    }
  };

  return new Transform({
    transform(chunk, _enc, cb) {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      const push = s => this.push(s);

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') {
          ensureStart(push);
          closeAllBlocks(push);
          push(formatSse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: finalUsage,
          }));
          push(formatSse('message_stop', { type: 'message_stop' }));
          if (onUsage) onUsage(finalUsage);
          return cb();
        }

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }

        if (parsed.usage) {
          finalUsage = {
            input_tokens: parsed.usage.prompt_tokens ?? finalUsage.input_tokens,
            output_tokens: parsed.usage.completion_tokens ?? finalUsage.output_tokens,
          };
        }

        const choice = parsed.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) stopReason = mapFinishReason(choice.finish_reason);

        const delta = choice.delta || {};
        const textPiece = typeof delta.content === 'string'
          ? delta.content
          : (typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '');

        if (textPiece) {
          ensureStart(push);
          if (textBlockIndex < 0) {
            textBlockIndex = nextBlockIndex++;
            push(formatSse('content_block_start', {
              type: 'content_block_start',
              index: textBlockIndex,
              content_block: { type: 'text', text: '' },
            }));
          }
          push(formatSse('content_block_delta', {
            type: 'content_block_delta',
            index: textBlockIndex,
            delta: { type: 'text_delta', text: textPiece },
          }));
        }

        if (Array.isArray(delta.tool_calls)) {
          ensureStart(push);
          closeTextBlock(push);
          for (const tc of delta.tool_calls) {
            const tcIdx = tc.index ?? 0;
            let tb = toolBlocks.get(tcIdx);
            if (!tb) {
              tb = {
                blockIndex: nextBlockIndex++,
                id: tc.id || `toolu_${Date.now()}_${tcIdx}`,
                name: tc.function?.name || 'tool',
                closed: false,
              };
              toolBlocks.set(tcIdx, tb);
              push(formatSse('content_block_start', {
                type: 'content_block_start',
                index: tb.blockIndex,
                content_block: { type: 'tool_use', id: tb.id, name: tb.name, input: {} },
              }));
            }
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0) {
              push(formatSse('content_block_delta', {
                type: 'content_block_delta',
                index: tb.blockIndex,
                delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
              }));
            }
          }
        }
      }
      cb();
    },
    flush(cb) {
      if (started) {
        const push = s => this.push(s);
        closeAllBlocks(push);
        if (onUsage) onUsage(finalUsage);
      }
      cb();
    },
  });
}
