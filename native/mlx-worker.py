"""Resident MLX dictation refinement worker. Stdout is reserved for the UTF-8 JSON-lines protocol."""

from collections.abc import Mapping
import contextlib
import json
import os
import sys


def send(message):
    print(json.dumps(message, ensure_ascii=False), flush=True)


def normalize_token_ids(raw):
    if isinstance(raw, Mapping) and 'input_ids' in raw:
        raw = raw['input_ids']
    elif hasattr(raw, 'input_ids'):
        raw = raw.input_ids
    if hasattr(raw, 'tolist'):
        raw = raw.tolist()
    if raw and isinstance(raw[0], list):
        raw = raw[0]
    return [int(tok) for tok in raw]


def cache_offset(cache):
    if not cache:
        return None
    offsets = [getattr(layer, 'offset', None) for layer in cache]
    first = offsets[0]
    if isinstance(first, int) and not isinstance(first, bool) and first >= 0 and all(
        isinstance(o, int) and not isinstance(o, bool) and o == first for o in offsets
    ):
        return first
    return None


with contextlib.redirect_stdout(sys.stderr):
    import mlx.core as mx
    from mlx_lm import load, stream_generate
    from mlx_lm.models.cache import can_trim_prompt_cache, make_prompt_cache, trim_prompt_cache
    from mlx_lm.sample_utils import make_sampler

    if not mx.metal.is_available():
        raise RuntimeError('MLX dictation refinement requires an Apple GPU')
    mx.set_default_device(mx.gpu)
    model_dir = os.environ['DR_MODEL_DIR']
    model, tokenizer = load(model_dir)
    sampler = make_sampler(temp=0.0)
    prompt_cache = make_prompt_cache(model)
    cached_tokens = []

    def encode_messages(messages):
        kwargs = {'tokenize': True, 'add_generation_prompt': True}
        try:
            encoded = tokenizer.apply_chat_template(messages, enable_thinking=False, **kwargs)
        except TypeError:
            encoded = tokenizer.apply_chat_template(messages, **kwargs)
        return normalize_token_ids(encoded)

    # Compile Metal kernels once without exposing any user input.
    warmup_tokens = encode_messages([{'role': 'user', 'content': 'ok'}])
    for _ in stream_generate(model, tokenizer, prompt=warmup_tokens, max_tokens=1, sampler=sampler):
        pass

send({'type': 'ready'})

for line in sys.stdin:
    try:
        request = json.loads(line)
        request_id = request['id']
    except (ValueError, KeyError, TypeError):
        continue
    req_type = request.get('type')
    if req_type == 'cancel':
        continue
    try:
        messages = request.get('messages')
        if not isinstance(messages, list):
            raise ValueError('messages must be a list')
        with contextlib.redirect_stdout(sys.stderr):
            prompt_tokens = encode_messages(messages)
        if req_type == 'count':
            send({'id': request_id, 'tokens': len(prompt_tokens)})
            continue
        with contextlib.redirect_stdout(sys.stderr):
            if req_type != 'complete':
                raise ValueError(f'Unknown request type: {req_type}')
            max_tokens = int(request.get('maxTokens', 96))
            if max_tokens <= 0 or not prompt_tokens:
                raise ValueError('Invalid completion request')

            if cached_tokens and cache_offset(prompt_cache) != len(cached_tokens):
                prompt_cache = make_prompt_cache(model)
                cached_tokens = []

            lcp = 0
            limit = min(len(cached_tokens), len(prompt_tokens))
            while lcp < limit and cached_tokens[lcp] == prompt_tokens[lcp]:
                lcp += 1
            common = min(lcp, len(prompt_tokens) - 1)

            if common > 0 and len(cached_tokens) > common:
                if can_trim_prompt_cache(prompt_cache):
                    trim_prompt_cache(prompt_cache, len(cached_tokens) - common)
                    suffix = prompt_tokens[common:]
                else:
                    prompt_cache = make_prompt_cache(model)
                    cached_tokens = []
                    suffix = prompt_tokens
            elif common == 0 and cached_tokens:
                prompt_cache = make_prompt_cache(model)
                cached_tokens = []
                suffix = prompt_tokens
            else:
                suffix = prompt_tokens[common:]

            text_parts = []
            generated = []
            finish_reason = None
            for response in stream_generate(
                model, tokenizer, prompt=suffix, max_tokens=max_tokens,
                sampler=sampler, prompt_cache=prompt_cache,
            ):
                text_parts.append(response.text)
                if hasattr(response, 'token') and response.token is not None:
                    generated.append(int(response.token))
                if response.finish_reason is not None:
                    finish_reason = response.finish_reason

            offset = cache_offset(prompt_cache)
            full_seq = prompt_tokens + generated
            if finish_reason == 'stop' and offset is not None and offset <= len(full_seq):
                cached_tokens = full_seq[:offset]
            else:
                prompt_cache = make_prompt_cache(model)
                cached_tokens = []

        send({
            'id': request_id,
            'text': ''.join(text_parts),
            'stoppedEos': finish_reason == 'stop',
            'stoppedLimited': finish_reason == 'length',
        })
    except Exception:
        prompt_cache = make_prompt_cache(model)
        cached_tokens = []
        send({'id': request_id, 'rejected': True})
