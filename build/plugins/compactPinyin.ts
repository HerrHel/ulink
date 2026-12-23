import type { Plugin } from 'vite'

// pinyin-pro 3.x 单字词典的值只用于 for...of。连续码点可直接迭代，
// 省去每个汉字的引号、逗号和数组槽位。词组、读音、顺序和多音字规则保持原样。
export function compactPinyin(source: string): string | undefined {
  const start = source.indexOf('const map = {')
  const end = source.indexOf('const DICT1 = new FastDictFactory();', start)
  if (start < 0 || end < 0) return
  if (!/Object\.keys\(map\)\.forEach\(\(key\) => \{\s*const chars = map\[key\];\s*for \(let char of chars\) \{\s*DICT1\.set\(char, key\);\s*\}\s*\}\);/.test(source.slice(end, end + 350))) return
  const dict = source.slice(start, end)
  // 仅处理完整的单码点字面量数组。字典结构变化时保留原库。
  const packed = dict.replace(/\[(?:\s*'\p{Script=Han}'\s*,?)+\s*\]/gu,
    list => JSON.stringify(list.match(/\p{Script=Han}/gu)!.join('')))
  if (packed === dict) return
  return source.slice(0, start) + packed + source.slice(end)
}

export function compactPinyinPlugin(): Plugin {
  return {
    name: 'ulink-compact-pinyin',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (id.replaceAll('\\', '/').endsWith('/pinyin-pro/dist/index.mjs')) return compactPinyin(code)
    },
  }
}
