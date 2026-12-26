export interface LlmClusterResult {
  clusters: Array<{
    theme: string;
    color: string;
    noteIds: string[];
  }>;
}

export interface LlmDiagramResult {
  title: string;
  nodes: Array<{
    key: string;
    label: string;
    kind: 'rect' | 'ellipse' | 'sticky';
    col: number;
    row: number;
    color?: string;
  }>;
  edges: Array<{
    from: string;
    to: string;
    label?: string;
  }>;
}

export interface LlmSummaryResult {
  title: string;
  overview: string;
  themes: string[];
  actionItems: string[];
}

export interface LlmCritiqueResult {
  findings: Array<{
    targetObjectId: string | null;
    severity: 'high' | 'medium' | 'low';
    title: string;
    comment: string;
  }>;
}

export async function callLlmJson<T>(
  systemPrompt: string,
  userPrompt: string
): Promise<{ data: T; engine: string } | null> {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    try {
      const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.3,
          },
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) {
          return { data: JSON.parse(stripFences(text)) as T, engine: `gemini:${model}` };
        }
      }
    } catch (err) {
      console.warn('[ai-worker] Gemini call failed, falling back:', err);
    }
  }

  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    try {
      const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const text = json.choices?.[0]?.message?.content;
        if (text) {
          return { data: JSON.parse(stripFences(text)) as T, engine: `openai:${model}` };
        }
      }
    } catch (err) {
      console.warn('[ai-worker] OpenAI call failed, falling back:', err);
    }
  }

  return null;
}

function stripFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return trimmed;
}
