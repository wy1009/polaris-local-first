const BRAVE_SEARCH_URL = 'https://api.search.brave.com/res/v1/web/search';
const BING_SEARCH_URL = 'https://www.bing.com/search';
export type SearchFetch = (url: URL, init: RequestInit) => Promise<Response>;

export type SearchResultItem = {
  title: string;
  url: string;
  snippet: string;
  source?: string;
};

export function decodeHtml(value: string) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

export function stripHtml(value: string) {
  return decodeHtml(value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function decodeBingResultUrl(rawHref: string) {
  const href = decodeHtml(rawHref);
  if (/^https?:\/\//i.test(href) && !href.includes('bing.com/ck/a')) {
    return href;
  }
  const match = href.match(/[?&]u=([^&]+)/);
  if (!match) return href;
  const encoded = decodeURIComponent(match[1]);
  if (!encoded.startsWith('a1')) return href;
  try {
    return Buffer.from(encoded.slice(2), 'base64').toString('utf8');
  } catch {
    return href;
  }
}

export async function runBraveSearch(query: string, maxResults: number, apiKey: string, request: SearchFetch = fetch, endpoint = BRAVE_SEARCH_URL): Promise<{ provider: string; results: SearchResultItem[] }> {
  if (!apiKey) {
    throw new Error('Brave Search API key missing');
  }

  const url = new URL(endpoint);
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(maxResults));

  const response = await request(url, {
    headers: {
      'Accept': 'application/json',
      'X-Subscription-Token': apiKey
    }
  });
  if (!response.ok) {
    throw new Error(`Brave search failed (${response.status})`);
  }

  const data = await response.json() as {
    web?: {
      results?: Array<{
        title?: string;
        url?: string;
        description?: string;
      }>;
    };
  };

  const results = (data.web?.results ?? [])
    .map((item) => ({
      title: item.title?.trim() || item.url?.trim() || '未命名结果',
      url: item.url?.trim() || '',
      snippet: item.description?.trim() || '',
      source: 'Brave'
    }))
    .filter((item) => item.url);

  return { provider: 'Brave Search', results };
}

export async function runBingSearch(query: string, maxResults: number, request: SearchFetch = fetch): Promise<{ provider: string; results: SearchResultItem[] }> {
  const url = new URL(BING_SEARCH_URL);
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(maxResults));
  url.searchParams.set('setlang', 'zh-Hans');

  const response = await request(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; PolarisBot/1.0; +https://vercel.app)',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
    }
  });
  if (!response.ok) {
    throw new Error(`Bing search failed (${response.status})`);
  }

  const html = await response.text();
  const sections = html.split(/<li class="b_algo"[\s>]/i).slice(1);
  const results: SearchResultItem[] = [];

  for (const section of sections) {
    if (results.length >= maxResults) break;
    const linkMatch = section.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const urlValue = decodeBingResultUrl(linkMatch[1]);
    if (!/^https?:\/\//i.test(urlValue)) continue;

    const snippetMatch = section.match(/<div class="b_caption"[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i);
    const sourceMatch = section.match(/<cite>([\s\S]*?)<\/cite>/i);
    results.push({
      title: stripHtml(linkMatch[2]) || urlValue,
      url: urlValue,
      snippet: snippetMatch ? stripHtml(snippetMatch[1]) : '',
      source: sourceMatch ? stripHtml(sourceMatch[1]) : 'Bing'
    });
  }

  return { provider: 'Bing', results };
}
