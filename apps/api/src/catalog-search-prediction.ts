// Index prefixes and single edits once. More than one plausible meaning requires
// a longer input. Different grammatical forms of one concept share a target.
export class SearchWordIndex {
  private readonly exact = new Map<string, Set<string>>();
  private readonly prefixes = new Map<string, Set<string>>();
  private readonly deletions = new Map<string, Set<string>>();

  add(word: string, target: string) {
    if (!/^[a-z]{3,30}$/.test(word)) return;
    let targets = this.exact.get(word);
    if (!targets) {
      this.exact.set(word, (targets = new Set()));
      for (let i = 3; i < word.length; i++) this.insert(this.prefixes, word.slice(0, i), word);
      for (let i = 0; i < word.length; i++)
        this.insert(this.deletions, word.slice(0, i) + word.slice(i + 1), word);
    }
    targets.add(target);
  }

  predict(word: string, allowTypo: boolean): string | undefined {
    if (!/^[a-z]{3,30}$/.test(word) || this.exact.has(word)) return;
    const prefixes = this.prefixes.get(word);
    if (prefixes) return this.uniqueTarget(prefixes);
    if (!allowTypo || word.length < 4) return;
    const candidates = new Set(this.deletions.get(word));
    for (let i = 0; i < word.length; i++) {
      const shortened = word.slice(0, i) + word.slice(i + 1);
      if (this.exact.has(shortened)) candidates.add(shortened);
      for (const candidate of this.deletions.get(shortened) ?? []) {
        if (
          candidate.length === word.length &&
          candidate.slice(0, i) === word.slice(0, i) &&
          candidate.slice(i + 1) === word.slice(i + 1)
        )
          candidates.add(candidate);
      }
      if (i + 1 < word.length) {
        const swapped = word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2);
        if (this.exact.has(swapped)) candidates.add(swapped);
      }
    }
    return this.uniqueTarget(candidates);
  }

  private insert(map: Map<string, Set<string>>, key: string, value: string) {
    let words = map.get(key);
    if (!words) map.set(key, (words = new Set()));
    words.add(value);
  }

  private uniqueTarget(words: Set<string>) {
    let result: string | undefined;
    for (const word of words)
      for (const target of this.exact.get(word)!) {
        if (result && result !== target) return;
        result = target;
      }
    return result;
  }
}
