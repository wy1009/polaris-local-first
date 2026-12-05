import { decodeHtml, stripHtml, runBraveSearch, runBingSearch, type SearchResultItem } from '../src/engines/server/searchProviders.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { fetchRemotePageWithSafeRedirects } from '../src/engines/server/remotePageReader.js';
import { isAllowedPolarisApiOrigin } from '../src/engines/server/corsOrigin.js';

const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 20;
const DEFAULT_READ_MAX_CHARS = 40_000;
const MAX_READ_MAX_CHARS = 80_000;
const DAILY_LIMIT = 60;
const rateCounts = new Map<string, { count: number; date: string }>();

function applyCors(req: VercelRequest, res: VercelResponse) {
  const origin = req.headers.origin || '';
  if (isAllowedPolarisApiOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Polaris-Device-Id');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function getUserId(req: VercelRequest): string {
  const deviceId = (req.headers['x-polaris-device-id'] as string)?.trim();
  if (deviceId) return deviceId;
  const forwarded = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  const ip = req.headers['x-real-ip'] as string;
  if (ip) return ip.trim();
  return 'anonymous';
}

function getRateLimitState(userId: string): { allowed: boolean; remaining: number } {
  const today = new Date().toISOString().slice(0, 10);
  const entry = rateCounts.get(userId);
  if (!entry || entry.date !== today) {
    return { allowed: true, remaining: DAILY_LIMIT };
  }
  if (entry.count >= DAILY_LIMIT) {
    return { allowed: false, remaining: 0 };
  }
  return { allowed: true, remaining: DAILY_LIMIT - entry.count };
}

function consumeRateLimit(userId: string): { remaining: number } {
  const today = new Date().toISOString().slice(0, 10);
  const entry = rateCounts.get(userId);
  const nextCount = !entry || entry.date !== today ? 1 : Math.min(entry.count + 1, DAILY_LIMIT);
  rateCounts.set(userId, { count: nextCount, date: today });
  return { remaining: Math.max(0, DAILY_LIMIT - nextCount) };
}

function htmlToReadableText(html: string) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  const description = metaTags
    .map((tag) => {
      const key = tag.match(/\b(?:property|name)\s*=\s*["']([^"']*)["']/i)?.[1]?.toLowerCase();
      if (!key || !['description', 'og:description', 'twitter:description'].includes(key)) return '';
      return decodeHtml(tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1] ?? '').trim();
    })
    .find(Boolean);
  const title = titleMatch ? stripHtml(titleMatch[1]) : null;
  const text = stripHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/section|\/article|\/h\d)>/gi, '\n')
  );
  return { title, text: [description, text].filter(Boolean).join('\n\n') };
}

function restrictedSocialPlatformLabel(rawUrl: string, finalUrl: string) {
  const urls = [rawUrl, finalUrl];
  for (const url of urls) {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      if (hostname === 'xhslink.com' || hostname.endsWith('.xhslink.com') || hostname === 'xiaohongshu.com' || hostname.endsWith('.xiaohongshu.com')) {
        return '小红书';
      }
      if (hostname === 'douyin.com' || hostname.endsWith('.douyin.com') || hostname === 'iesdouyin.com' || hostname.endsWith('.iesdouyin.com') || hostname === 'v.douyin.com') {
        return '抖音';
      }
    } catch {
      // Fetch validation owns URL safety; this helper only improves platform
      // failure wording when either URL is parseable.
    }
  }
  return '';
}

function restrictedSocialPlatformError(platform: string) {
  return `${platform}没有向网页读取器返回正文；这通常是平台登录、App 跳转或风控限制，不代表链接失效。请让用户贴出正文/截图，或改用标题和关键词搜索结果交叉确认。`;
}

function remotePageUserAgent(rawUrl: string) {
  const platform = restrictedSocialPlatformLabel(rawUrl, rawUrl);
  if (platform === '抖音') {
    return 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  }
  return 'Mozilla/5.0 (compatible; PolarisBot/1.0; +https://vercel.app)';
}

function isRestrictedSocialPlatformShell(platform: string, title: string | null, text: string) {
  const content = `${title ?? ''}\n${text}`.trim();
  if (!platform || !content) return false;
  if (platform === '小红书') {
    return /你访问的页面不见了|errorCode=-?510001|404\s*page\s*not\s*found|页面不存在|请稍后重试/i.test(content);
  }
  if (platform === '抖音') {
    return /please\s*wait|页面不存在|内容不存在|登录后观看|安全验证|验证码|404\s*page\s*not\s*found/i.test(content);
  }
  return false;
}

function shouldReturnReadablePlatformShell(platform: string) {
  return platform === '小红书';
}

async function readRemotePage(rawUrl: string, maxChars: number) {
  const { response, finalUrl } = await fetchRemotePageWithSafeRedirects(rawUrl, {
    headers: {
      'User-Agent': remotePageUserAgent(rawUrl),
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
    }
  });
  const restrictedPlatform = restrictedSocialPlatformLabel(rawUrl, finalUrl);
  const contentType = response.headers.get('content-type') || '';
  const readableContentType = /text\/html|text\/plain|application\/xhtml\+xml/i.test(contentType);
  if (!response.ok && !(shouldReturnReadablePlatformShell(restrictedPlatform) && readableContentType)) {
    if (restrictedPlatform) {
      throw new Error(restrictedSocialPlatformError(restrictedPlatform));
    }
    throw new Error(`网页读取失败（${response.status}）`);
  }

  if (!readableContentType) {
    throw new Error(`暂时只支持读取文本网页，当前类型是 ${contentType || 'unknown'}。`);
  }

  const body = await response.text();
  const parsed = /text\/plain/i.test(contentType)
    ? { title: null, text: body.replace(/\s+/g, ' ').trim() }
    : htmlToReadableText(body);
  const originalLength = parsed.text.length;
  const text = parsed.text.slice(0, maxChars).trim();

  if (!text) {
    throw new Error('这个网页没有可读取的正文内容。');
  }
  if (
    isRestrictedSocialPlatformShell(restrictedPlatform, parsed.title, text) &&
    !shouldReturnReadablePlatformShell(restrictedPlatform)
  ) {
    throw new Error(restrictedSocialPlatformError(restrictedPlatform));
  }

  return {
    url: finalUrl,
    title: parsed.title,
    text,
    truncated: text.length < originalLength,
    originalLength
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyCors(req, res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: { message: 'Method not allowed', type: 'invalid_request' } });
    return;
  }

  const body = req.body || {};
  const userId = getUserId(req);
  const setRateLimitHeaders = (remaining: number) => {
    res.setHeader('X-RateLimit-Limit', String(DAILY_LIMIT));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining)));
  };
  try {
    if (body.mode === 'read') {
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      const maxChars = Math.max(1000, Math.min(MAX_READ_MAX_CHARS, Number(body.maxChars) || DEFAULT_READ_MAX_CHARS));
      if (!url) {
        res.status(400).json({ error: { message: '缺少 url', type: 'invalid_request' } });
        return;
      }

      const rateLimit = getRateLimitState(userId);
      setRateLimitHeaders(rateLimit.remaining);
      if (!rateLimit.allowed) {
        res.status(429).json({ error: { message: '今天的联网查询次数用完了，明天再来吧。', type: 'rate_limit' } });
        return;
      }

      const page = await readRemotePage(url, maxChars);
      const nextRateLimit = consumeRateLimit(userId);
      setRateLimitHeaders(nextRateLimit.remaining);
      res.status(200).json({
        ...page,
        provider: 'remote-page'
      });
      return;
    }

    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const maxResults = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Number(body.maxResults) || DEFAULT_SEARCH_LIMIT));
    if (!query) {
      res.status(400).json({ error: { message: '缺少 query', type: 'invalid_request' } });
      return;
    }

    const rateLimit = getRateLimitState(userId);
    setRateLimitHeaders(rateLimit.remaining);
    if (!rateLimit.allowed) {
      res.status(429).json({ error: { message: '今天的联网查询次数用完了，明天再来吧。', type: 'rate_limit' } });
      return;
    }

    let provider = '';
    let results: SearchResultItem[] = [];
    try {
      const brave = await runBraveSearch(query, maxResults, process.env.BRAVE_SEARCH_API_KEY?.trim() || '');
      provider = brave.provider;
      results = brave.results;
    } catch {
      const bing = await runBingSearch(query, maxResults);
      provider = bing.provider;
      results = bing.results;
    }

    const nextRateLimit = consumeRateLimit(userId);
    setRateLimitHeaders(nextRateLimit.remaining);
    res.status(200).json({
      query,
      provider,
      results: results.slice(0, maxResults)
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '搜索服务失败。';
    setRateLimitHeaders(getRateLimitState(userId).remaining);
    res.status(502).json({ error: { message, type: 'search_error' } });
  }
}
