export const tracking = 'get_order_tracking';
export const delay = 'explain_order_delay';
export type Tool = typeof tracking | typeof delay;

// Small supervised nearest-neighbour model. Labels, vocabulary and examples are
// versioned here so the keyless path can be reproduced offline.
const examples = {
  [tracking]: [
    'where is my order', 'where is my food', 'where is it', 'where is my rider',
    'what is the current status of my order', 'track my order', 'track delivery',
    'when will my food arrive', 'when is it coming', 'how long until delivery',
    'show me the rider location', 'what is the eta', 'how far away is the rider',
    'has my order been picked up', 'is it delivered', 'is my order ready', 'order update',
    'where is the driver', 'what time will it arrive', 'has the restaurant accepted',
    'how much longer', 'where is my delivery partner', 'find my courier',
    'where is my delivery', 'has my order arrived', 'is the food on the way',
    'is the courier nearby', 'how close is my rider', 'is the driver near me',
  ],
  [delay]: [
    'why is it late', 'why is my order delayed', 'why is delivery taking so long',
    'what is causing the delay', 'why has my food not arrived yet', 'still waiting for my food',
    'what is holding up my order', 'what went wrong', 'is it running late',
    'why is my rider stuck', 'is the kitchen slow', 'why is there no rider yet',
    'why has nobody picked up my order', 'any reason for the delay', 'is it traffic',
    'is there any delay', 'what caused the holdup', 'is my order on time',
    'is my delivery overdue', 'why is my order not here yet', 'why the wait', 'delivery is behind schedule',
  ],
  other: [
    'cancel my order', 'change the address', 'where is my refund', 'refund my money',
    'contact the driver', 'what is on the menu', 'help me', 'place a new order',
    'order', 'payment', 'is my order', 'my food', 'delivery', 'rider',
    'how is everything going', 'hello', 'can you change my delivery',
  ],
};
const normalize = (text: string) => text.toLowerCase()
  .replace(/['’]s\b/g,' is').replace(/n['’]t\b/g,' not');
const words = (text: string) => normalize(text).match(/[a-z]+/g) ?? [];
const stop = new Set('a an the my me of is are was it can you please tell i to for do has have been this so'.split(' '));
// Normalize job titles for similarity only. Keep the outbound privacy vocabulary separate.
const normalizeTerm = (word:string) => word==='driver'||word==='courier' ? 'rider' : word;
const tokens = (text: string) => new Set(words(text).filter(w => !stop.has(w)).map(normalizeTerm));
const samples = Object.entries(examples).flatMap(([label,phrases]) =>
  phrases.map(phrase => ({ label, vector: tokens(phrase) })));
const vocabulary = new Set(Object.values(examples).flat().flatMap(words));
const weights = new Map([...vocabulary].map(word => [word,
  1 + Math.log((samples.length+1)/(1+samples.filter(s => s.vector.has(word)).length))]));

function similarity(a: Set<string>, b: Set<string>) {
  let dot = 0, aa = 0, bb = 0;
  for (const term of new Set([...a,...b])) {
    const square = (weights.get(term) ?? 0) ** 2;
    if (a.has(term)) aa += square;
    if (b.has(term)) bb += square;
    if (a.has(term) && b.has(term)) dot += square;
  }
  return dot / Math.sqrt(aa*bb) || 0;
}

export function classify(question: string): Tool | null {
  const vector = tokens(question);
  // Do not interpret commands as questions just because they mention a status.
  if (['cancel','change','mark','set','refund','delete'].some(word => vector.has(word))) return null;
  const scores = { [tracking]: 0, [delay]: 0, other: 0 };
  for (const sample of samples) {
    const key = sample.label as keyof typeof scores;
    scores[key] = Math.max(scores[key], similarity(vector,sample.vector));
  }
  const [best,second] = Object.entries(scores).sort((a,b) => b[1]-a[1]);
  if (best[1]<0.42 || best[1]-second[1]<0.06 || best[0]==='other') return null;
  return best[0] as Tool;
}

// Send only a bounded sequence of known support terms. Sensitive or free-form
// input stays local, including names, coordinates, IDs and pasted credentials.
export function safeQuestion(question: string) {
  const text = normalize(question.trim());
  if (!/^[a-z ]+[?.!]*$/.test(text)) return null;
  const parts = words(text);
  if (!parts.length || parts.length > 18 || parts.some(w=>!vocabulary.has(w))) return null;
  return parts.join(' ');
}
