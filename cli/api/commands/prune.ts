import { matchesFilter, parseFilter } from "sa/cli/api/commands/filter";
import { targetAsReadableString, targetStringifier } from "sa/core/targets";
import * as utils from "sa/core/utils";
import { sqlanvil } from "sa/protos/ts";

type CompileAction =
  | sqlanvil.ITable
  | sqlanvil.IOperation
  | sqlanvil.IAssertion
  | sqlanvil.IExport
  | sqlanvil.IImport
  | sqlanvil.IExtract
  | sqlanvil.IScript;

// Actions are indexed by their exact target (upstream #2497), not by its readable string: two
// distinct targets can render to the same "a.b.c", which made selection, --include-deps and
// --tags mix the two up.
function targetKey(target?: sqlanvil.ITarget | null): string | undefined {
  return target ? targetStringifier.stringify(target) : undefined;
}

function formatTargetParts(target: sqlanvil.ITarget): string {
  const parts = [
    target.database ? `database: "${target.database}"` : undefined,
    target.schema ? `schema: "${target.schema}"` : undefined,
    target.name ? `name: "${target.name}"` : undefined,
  ].filter(Boolean);
  return `{ ${parts.join(", ")} }`;
}

export function prune(
  compiledGraph: sqlanvil.ICompiledGraph,
  runConfig: sqlanvil.IRunConfig,
): sqlanvil.ICompiledGraph {
  (compiledGraph.tables || []).forEach(utils.setOrValidateTableEnumType);
  const { includedActionKeys, keyByAction } = computeIncludedActionKeys(compiledGraph, runConfig);
  const isActionIncluded = (action: CompileAction) => {
    const key = keyByAction.get(action);
    return key !== undefined && includedActionKeys.has(key);
  };
  const isTargetIncluded = (target?: sqlanvil.ITarget | null) => {
    const key = targetKey(target);
    return key !== undefined && includedActionKeys.has(key);
  };
  return {
    ...compiledGraph,
    tables: (compiledGraph.tables || []).filter(isActionIncluded),
    assertions: (compiledGraph.assertions || []).filter(isActionIncluded),
    operations: (compiledGraph.operations || []).filter(isActionIncluded),
    exports: (compiledGraph.exports || []).filter(isActionIncluded),
    imports: (compiledGraph.imports || []).filter(isActionIncluded),
    // Extracts (runner-extract source materializations) prune like any other action: a
    // selective run only reads a source if a selected action depends on it (--include-deps
    // pulls it in) — it shouldn't re-extract (and bill) unrelated sources.
    extracts: (compiledGraph.extracts || []).filter(isActionIncluded),
    scripts: (compiledGraph.scripts || []).filter(isActionIncluded),
    // `targets` is declarative output, but `compile` prints it, so it has to agree with the
    // filtered action lists (upstream 3.0.63 #2212, written against our own action set).
    targets: (compiledGraph.targets || []).filter(isTargetIncluded),
  };
}

function computeIncludedActionKeys(
  compiledGraph: sqlanvil.ICompiledGraph,
  runConfig: sqlanvil.IRunConfig,
): { includedActionKeys: Set<string>; keyByAction: Map<CompileAction, string> } {
  const allActions: CompileAction[] = [].concat(
    compiledGraph.tables || [],
    compiledGraph.operations || [],
    compiledGraph.assertions || [],
    compiledGraph.exports || [],
    compiledGraph.imports || [],
    compiledGraph.extracts || [],
    compiledGraph.scripts || [],
  );

  const allActionKeys = new Set<string>();
  const keyByAction = new Map<CompileAction, string>();
  const keyedActions: Array<{ action: CompileAction; key: string }> = [];
  allActions.forEach((action) => {
    const key = targetKey(action?.target);
    if (key !== undefined) {
      allActionKeys.add(key);
      keyByAction.set(action, key);
      keyedActions.push({ action, key });
    }
  });

  const hasActionSelector = runConfig.actions?.length > 0;
  const hasTagSelector = runConfig.tags?.length > 0;
  // A filter is a selector even when it matches nothing: it must never fall back to "all actions"
  // (upstream #2492).
  const hasFilter = !!runConfig.filter;
  if (hasFilter && (hasActionSelector || hasTagSelector)) {
    // How a filter would combine with them (union or intersection) is left open for now.
    throw new Error("A filter can't be combined with actions or tags.");
  }

  // If no selectors, return all actions.
  if (!hasActionSelector && !hasTagSelector && !hasFilter) {
    return { includedActionKeys: allActionKeys, keyByAction };
  }

  const includedActionKeys = new Set<string>();

  // Add all actions included by action filters.
  if (hasActionSelector) {
    const candidates: utils.IMatchCandidate[] = keyedActions.map(({ action, key }) => {
      const fullName = targetAsReadableString(action.target);
      return {
        fullName,
        shortName: action.target.name,
        key,
        disambiguatedName: `${fullName} (${formatTargetParts(action.target)})`,
      };
    });
    utils
      .matchCandidatePatterns(runConfig.actions, candidates)
      .forEach((actionKey) => includedActionKeys.add(actionKey));
  }

  if (hasFilter) {
    const filter = parseFilter(runConfig.filter);
    keyedActions.forEach(({ action, key }) => {
      if (matchesFilter(filter, action.tags || [])) {
        includedActionKeys.add(key);
      }
    });
  }

  // Determine actions selected with --tag option and update applicable actions.
  if (hasTagSelector) {
    keyedActions.forEach(({ action, key }) => {
      if (action.tags?.some((tag) => runConfig.tags.includes(tag))) {
        includedActionKeys.add(key);
      }
    });
  }

  const dependencyKeysByActionKey = new Map<string, string[]>();
  const dependentKeysByActionKey = new Map<string, string[]>();
  if (runConfig.includeDependencies || runConfig.includeDependents) {
    keyedActions.forEach(({ action, key }) => {
      const dependencyKeys: string[] = [];
      (action.dependencyTargets || []).forEach((dependency) => {
        const dependencyKey = targetKey(dependency);
        if (dependencyKey !== undefined && allActionKeys.has(dependencyKey)) {
          dependencyKeys.push(dependencyKey);
          let dependents = dependentKeysByActionKey.get(dependencyKey);
          if (!dependents) {
            dependents = [];
            dependentKeysByActionKey.set(dependencyKey, dependents);
          }
          dependents.push(key);
        }
      });
      dependencyKeysByActionKey.set(key, dependencyKeys);
    });
  }

  // Compute all transitive dependencies.
  if (runConfig.includeDependencies) {
    const queue = [...includedActionKeys];
    while (queue.length > 0) {
      const actionKey = queue.pop();
      (dependencyKeysByActionKey.get(actionKey) || []).forEach((dependencyKey) => {
        if (!includedActionKeys.has(dependencyKey)) {
          queue.push(dependencyKey);
          includedActionKeys.add(dependencyKey);
        }
      });
    }
  }

  // Compute all transitive dependents.
  if (runConfig.includeDependents) {
    const queue = [...includedActionKeys];
    while (queue.length > 0) {
      const actionKey = queue.pop();
      (dependentKeysByActionKey.get(actionKey) || []).forEach((dependentKey) => {
        if (!includedActionKeys.has(dependentKey)) {
          queue.push(dependentKey);
          includedActionKeys.add(dependentKey);
        }
      });
    }
  }

  return { includedActionKeys, keyByAction };
}
