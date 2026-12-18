// One prepared transport per logical request. open resolves on HTTP acceptance and returns
// a reader; the runner can announce a resume before any deltas, regardless of protocol.
import { GATEWAY_PROVIDER } from './providers.js';
import { loadGatewayModels } from './gateway.js';
import { resolveRoute, modelCapabilities, providerOf, parseMaxTokensLimit, learnOutputLimit, refuseResponses } from './model-routing.js';
import { messagesTransport } from './messages.js';
import { chatTransport } from './openai-chat.js';
import { responsesTransport } from './openai-responses.js';
import { fitImagesIn } from '../utils/images.js';
import { rejectLegacyMedia } from './media.js';
import { APIError } from './api-error.js';

// fitImagesIn edits blocks in place. Keep those edits local to the request, including images
// nested in tool results. A parallel call (or a later switch back) may still need the original.
function ownImages(list, originals) {
  let copy;
  for (const [i, block] of list.entries()) {
    if (block.type === 'image') {
      const image = { ...block };
      if (!originals && image.source?.type !== 'base64') delete image.original;
      (copy ??= list.slice())[i] = image;
    } else if ((block.role || block.type === 'tool_result') && Array.isArray(block.content)) {
      const content = ownImages(block.content, originals);
      if (content !== block.content) (copy ??= list.slice())[i] = { ...block, content };
    }
  }
  return copy || list;
}

export async function createTransport(config, request, signal) {
  const checkAbort = () => {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', partial: [] });
  };
  checkAbort();
  if (providerOf(request.model) === GATEWAY_PROVIDER) await loadGatewayModels(config, signal);
  checkAbort();
  const route = resolveRoute(config, request.model);
  const capabilities = modelCapabilities(request.model, config, route);
  let legacyEffort;
  const prepare = (native) => {
    if (config.sources?.serviceTier === '--fast flag' && config.serviceTier === 'fast' && request.cacheBucket !== 'other' &&
        (!native || !capabilities.fast || (request.effort ?? config.effort) === 'persistent')) {
      throw new APIError('--fast requires a supported direct OpenAI model and fixed reasoning mode.', { status: 400, retryable: false });
    }
    const messages = ownImages(request.messages, native && capabilities.originalImages);
    if (native) return responsesTransport(config, { ...request, messages }, route, capabilities);
    rejectLegacyMedia(messages);
    if (route.fallbackReason) legacyEffort = request.effort === undefined ? config.effort : request.effort;
    const create = route.ep.protocol === 'openai' ? chatTransport : messagesTransport;
    return create(config, { ...request, messages }, route);
  };
  let adapter = prepare(route.native);
  let fitOriginals = !capabilities.originalImages;
  let imagesFitted = false;
  return {
    ep: route.ep,
    async open(options) {
      if (fitOriginals) {
        await fitImagesIn(adapter.messages, { onlyOriginal: true });
        fitOriginals = false;
      }
      if (route.fallbackReason) options.effortReport?.legacy(route.key, legacyEffort, route.ep.protocol);
      return adapter.open(options);
    },
    async recover(err, emitted) {
      const recovery = adapter.recover(err, emitted);
      if (recovery === 'legacy') {
        rejectLegacyMedia(request.messages);
        refuseResponses(route.key);
        route.fallbackReason = 'responses_unavailable';
        adapter = prepare(false);
        fitOriginals = true;
        imagesFitted = false;
        return true;
      }
      if (recovery) return true;
      if (err.status !== 400) return false;
      if (!imagesFitted && /image|original/i.test(err.message) && /dimension|pixels|exceed|too large|too big|original/i.test(err.message)) {
        imagesFitted = true;
        if (await fitImagesIn(adapter.messages)) return true;
      }
      const limit = parseMaxTokensLimit(err.message);
      if (!limit || !(limit < adapter.maxTokens)) return false;
      learnOutputLimit(route.key, limit);
      adapter.limit(limit);
      return true;
    },
  };
}
