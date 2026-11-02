export function matchesJourney(stages: Array<{ name: string }>, from?: string, to?: string) {
  const fromIndex = from ? stages.findIndex((stage) => stage.name.toLowerCase().includes(from.toLowerCase())) : 0;
  const toIndex = to ? stages.findIndex((stage) => stage.name.toLowerCase().includes(to.toLowerCase())) : stages.length - 1;
  return fromIndex >= 0 && toIndex >= 0 && fromIndex < toIndex;
}
