// Keep missing receipt fields distinct from a provider reporting zero.
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < 2 ** 40
    ? value
    : null;
}
export class UsageReceipt {
  input: number | null = null; // All prompt tokens, including cache reads and writes.
  hit: number | null = null;
  output: number | null = null;

  private completionsFinished = false;
  private anthropicInput: number | null = null;
  private written = 0;

  observe(event: unknown, api: string) {
    const chunk = object(event);
    if (api === 'openai-completions') {
      const choice = Array.isArray(chunk.choices) ? object(chunk.choices[0]) : {};
      if (choice.finish_reason) this.completionsFinished = true;
      // Some compatible providers attach provisional cumulative counts to every delta.
      if (Array.isArray(chunk.choices) && chunk.choices.length && !this.completionsFinished) return;
      const usage = object(chunk.usage ?? choice.usage);
      if (!Object.keys(usage).length) return;
      this.hit = count(
        object(usage.prompt_tokens_details).cached_tokens ??
          usage.prompt_cache_hit_tokens ??
          usage.cached_tokens,
      );
      const miss = count(usage.prompt_cache_miss_tokens);
      this.input =
        count(usage.prompt_tokens) ?? (this.hit !== null && miss !== null ? this.hit + miss : null);
      if (this.hit === null && this.input !== null && miss !== null) this.hit = this.input - miss;
      if (
        this.hit !== null &&
        (this.hit < 0 ||
          (this.input !== null &&
            (this.hit > this.input || (miss !== null && this.hit + miss !== this.input))))
      )
        this.hit = null;
      this.output = count(usage.completion_tokens);
    } else if (api === 'openai-responses') {
      const usage = object(object(chunk.response).usage);
      if (!Object.keys(usage).length) return;
      this.input = count(usage.input_tokens);
      this.hit = count(object(usage.input_tokens_details).cached_tokens);
      this.output = count(usage.output_tokens);
    } else if (api === 'google-generative-ai') {
      const usage = object(chunk.usageMetadata);
      if (!Object.keys(usage).length) return;
      this.input = count(usage.promptTokenCount);
      this.hit = count(usage.cachedContentTokenCount);
      const visible = count(usage.candidatesTokenCount);
      this.output = visible === null ? null : visible + (count(usage.thoughtsTokenCount) ?? 0);
    } else if (api === 'anthropic-messages') {
      const usage = object(chunk.type === 'message_start' ? object(chunk.message).usage : chunk.usage);
      this.anthropicInput = count(usage.input_tokens) ?? this.anthropicInput;
      this.hit = count(usage.cache_read_input_tokens) ?? this.hit;
      this.written = count(usage.cache_creation_input_tokens) ?? this.written;
      if (this.anthropicInput !== null) this.input = this.anthropicInput + (this.hit ?? 0) + this.written;
      this.output = count(usage.output_tokens) ?? this.output;
    }
  }
  // Same CNY estimate as the original gateway, fixed in each receipt at write time.
  nanoyuan(host: string, model: string) {
    if (
      host !== 'api.siliconflow.cn' ||
      !['Pro/deepseek-ai/DeepSeek-V3.2', 'deepseek-ai/DeepSeek-V3.2'].includes(model) ||
      this.hit === null ||
      this.input === null ||
      this.hit > this.input ||
      this.output === null
    )
      return null;
    return this.hit * 400 + (this.input - this.hit) * 4000 + this.output * 6000;
  }
}
