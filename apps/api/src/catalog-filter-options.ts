interface Condition {
  source: string;
  values: string[];
}
interface Option {
  id: string;
  label: string;
  visible: boolean;
  conditions: Condition[];
}
interface Node {
  mode: string;
  sources: string[];
  options: Option[];
  children: Node[];
  autoAddOptions?: boolean | undefined;
  style: string;
  unit?: string;
}
const optionNames = new Intl.Collator('sr-Latn', { numeric: true });

/** Expand a response, never the stored draft. Hidden/merged conditions reserve their values too. */
export function automaticFilterOptions<T extends Node>(
  nodes: T[],
  read: (source: string) => string[],
  department?: string
): T[] {
  return nodes.map((node) => {
    if (node.mode === 'group')
      return { ...node, children: automaticFilterOptions(node.children, read, department) };
    const sources =
      node.autoAddOptions === false
        ? node.sources.filter((source) => department === 'satovi' && source === 'gender')
        : node.sources;
    if (!sources.length) return node;
    const reserved = new Map<string, Set<string>>();
    for (const option of node.options)
      for (const condition of option.conditions) {
        let values = reserved.get(condition.source);
        if (!values) {
          values = new Set();
          reserved.set(condition.source, values);
        }
        for (const value of condition.values) values.add(value);
      }
    const additions = sources.flatMap((source) =>
      [...new Set(read(source))]
        .filter((value) => value && !reserved.get(source)?.has(value))
        .filter((value) => node.autoAddOptions !== false || value === 'Dečiji')
        .filter((value) => {
          if (node.style !== 'range') return true;
          const match = value.replace(',', '.').match(/^(\d+(?:\.\d+)?)\s*([^\d]*)$/);
          return (
            !!match &&
            (!match[2]?.trim() || match[2].trim().toLowerCase() === (node.unit || '').toLowerCase())
          );
        })
        .sort(optionNames.compare)
        .map((value) => ({
          id: `auto_${encodeURIComponent(source)}:${encodeURIComponent(value)}`,
          label: source.startsWith('feature:') ? source.slice(8) : value,
          visible: true,
          color: '',
          image: '',
          conditions: [{ source, values: [value] }]
        }))
    );
    return { ...node, options: [...node.options, ...additions] };
  });
}
