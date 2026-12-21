import { Session } from "sa/core/session";
import {
  hasInvalidProjectColonUsage,
  resolvableAsActionConfigTarget,
  stripProjectDomainPrefix,
} from "sa/core/targets";
import { sqlanvil } from "sa/protos/ts";

/**
 * Returns a shallow copy of an inline `assertions` block with the legacy shapes normalized: a
 * string `uniqueKey` or `nonNull` becomes a one-element array, and each `string[]` entry of
 * `uniqueKeys` becomes a `UniqueKey` message. (Upstream keeps this in
 * `LegacyConfigConverter.normalizeInlineAssertions`; here it lives with `ActionBuilder` so that
 * `base.ts` does not import `core/actions/index.ts`.)
 */
export function normalizeLegacyInlineAssertionShapes<T extends Record<string, any>>(
  assertions: T,
): T {
  // Shallow-clone before in-place coercions so we don't mutate a caller-shared object.
  const normalized: any = { ...assertions };
  if (typeof normalized.uniqueKey === "string") {
    normalized.uniqueKey = [normalized.uniqueKey];
  }
  if (Array.isArray(normalized.uniqueKeys)) {
    normalized.uniqueKeys = normalized.uniqueKeys.map((uniqueKey: any) =>
      Array.isArray(uniqueKey)
        ? sqlanvil.ActionConfig.TableAssertionsConfig.UniqueKey.create({ uniqueKey })
        : uniqueKey,
    );
  }
  if (typeof normalized.nonNull === "string") {
    normalized.nonNull = [normalized.nonNull];
  }
  return normalized;
}

/** A field of an action target that `ActionBuilder.applySessionToTarget` can validate. */
export type TargetField = "name" | "schema" | "database";

/** The target fields of an action proto that the fluent `.database()` and `.schema()` setters update. */
interface ITargetedActionProto {
  target?: sqlanvil.ITarget | null;
  canonicalTarget?: sqlanvil.ITarget | null;
  fileName?: string | null;
}

function legacyAliasConflictMessage(legacyKey: string, modernKey: string) {
  return (
    `'${legacyKey}' is a legacy alias for '${modernKey}'; cannot specify both at the same time. ` +
    `It's recommended to use '${modernKey}'.`
  );
}

/** The file to attribute legacy config errors to, before or after `fileName` is normalized. */
function legacyConfigFileName(config: Record<string, any>, fileName?: string): string | undefined {
  return fileName || config.filename || config.fileName;
}

export abstract class ActionBuilder<T> {
  public session: Session;
  public includeAssertionsForDependency: Map<string, boolean> = new Map();
  private hasConfiguredInlineAssertions = false;
  private uniqueKeyAssertions: any[] = [];
  private rowConditionsAssertion?: any;
  /**
   * The dataset explicitly configured for this action's inline assertions (`assertions.dataset`),
   * if any. Takes precedence over the project-level default assertion dataset.
   */
  private inlineAssertionsDataset?: string;
  /**
   * The project explicitly configured for this action's inline assertions (`assertions.project`),
   * if any. Takes precedence over the project of the action itself.
   */
  private inlineAssertionsProject?: string;

  constructor(session?: Session) {
    this.session = session;
  }

  public applySessionToTarget(
    targetFromConfig: sqlanvil.Target,
    projectConfig: sqlanvil.ProjectConfig,
    fileName?: string,
    options?: {
      validateTarget?: boolean;
      /**
       * The fields of `targetFromConfig` to validate; all of them by default. Setters that change a
       * single field of an already resolved target (`.database()`, `.schema()`) validate only that
       * field, so that each value is checked once and resolved defaults are not checked at all.
       */
      validateFields?: TargetField[];
      useDefaultAssertionDataset?: boolean;
    },
  ): sqlanvil.Target {
    const defaultSchema = options?.useDefaultAssertionDataset
      ? projectConfig.assertionSchema || projectConfig.defaultSchema
      : projectConfig.defaultSchema;
    const target = sqlanvil.Target.create({
      name: targetFromConfig.name,
      schema: targetFromConfig.schema || defaultSchema || undefined,
      database: targetFromConfig.database || projectConfig.defaultDatabase || undefined,
    });
    if (options?.validateTarget) {
      // Only values set on the action are checked (upstream #2488), so a '.' in defaultProject or
      // defaultDataset compiles as it did before 3.1.6. A missing dataset is still a compile error
      // (Session.checkActionTargetsHaveDataset, upstream #2461), which upstream #2488 reverted
      // and sqlanvil keeps.
      this.validateTarget(targetFromConfig, target, fileName, options.validateFields);
    }
    return target;
  }

  public finalizeTarget(targetFromConfig: sqlanvil.Target): sqlanvil.Target {
    return this.session.finalizeTarget(targetFromConfig);
  }

  protected setTargetDatabase(
    proto: ITargetedActionProto,
    database: string,
    useDefaultAssertionDataset = false,
  ) {
    this.setTargetOverrides(proto, { database }, useDefaultAssertionDataset);
  }

  protected setTargetSchema(
    proto: ITargetedActionProto,
    schema: string,
    useDefaultAssertionDataset = false,
  ) {
    this.setTargetOverrides(proto, { schema }, useDefaultAssertionDataset);
  }

  private setTargetOverrides(
    proto: ITargetedActionProto,
    overrides: { database?: string; schema?: string },
    useDefaultAssertionDataset = false,
  ) {
    // Only the overridden fields are validated, so resolved defaults are not checked again.
    const validateFields = Object.keys(overrides) as TargetField[];
    proto.target = this.applySessionToTarget(
      sqlanvil.Target.create({ ...proto.target, ...overrides }),
      this.session.projectConfig,
      proto.fileName,
      { validateTarget: true, validateFields, useDefaultAssertionDataset },
    );
    proto.canonicalTarget = this.applySessionToTarget(
      sqlanvil.Target.create({ ...(proto.canonicalTarget || proto.target), ...overrides }),
      this.session.canonicalProjectConfig,
      undefined,
      { validateTarget: false, useDefaultAssertionDataset },
    );
  }

  /** Retrieves the filename from the config. */
  public abstract getFileName(): string;

  /** Retrieves the resolved target from the proto. */
  public abstract getTarget(): sqlanvil.Target;

  /** Creates the final protobuf representation. */
  public abstract compile(): T;

  protected checkNoExistingInlineAssertions(): boolean {
    if (!this.hasConfiguredInlineAssertions) {
      return true;
    }
    this.session.compileError(
      new Error(
        "Inline assertions have already been defined for this action. " +
          "Combine all assertions into a single 'assertions' config or '.assertions()' call.",
      ),
      this.getFileName(),
      this.getTarget(),
    );
    return false;
  }

  protected generateInlineAssertions(
    tableAssertionsConfig: sqlanvil.ActionConfig.ITableAssertionsConfig,
    proto: sqlanvil.Table,
  ) {
    this.hasConfiguredInlineAssertions = true;
    this.uniqueKeyAssertions = [];
    this.rowConditionsAssertion = undefined;
    if (!!tableAssertionsConfig.uniqueKey?.length && !!tableAssertionsConfig.uniqueKeys?.length) {
      this.session.compileError(
        new Error("Specify at most one of 'assertions.uniqueKey' and 'assertions.uniqueKeys'."),
      );
    }
    let uniqueKeys = tableAssertionsConfig.uniqueKeys?.map((uniqueKey) =>
      sqlanvil.ActionConfig.TableAssertionsConfig.UniqueKey.create(uniqueKey),
    );
    if (!!tableAssertionsConfig.uniqueKey?.length) {
      uniqueKeys = [
        sqlanvil.ActionConfig.TableAssertionsConfig.UniqueKey.create({
          uniqueKey: tableAssertionsConfig.uniqueKey,
        }),
      ];
    }
    this.inlineAssertionsProject = tableAssertionsConfig.project || undefined;
    // Precedence: action-level assertion project, then the project of the parent action (which
    // itself falls back to the default project). Only an explicitly configured project or dataset
    // is passed in the assertion config, so that inherited values are not validated again as if
    // they were set on the assertion (upstream #2488).
    const inheritedProject = !this.inlineAssertionsProject
      ? proto.target.database || undefined
      : undefined;
    this.inlineAssertionsDataset = tableAssertionsConfig.dataset || undefined;
    const inheritedDataset = !this.inlineAssertionsDataset
      ? this.session.projectConfig.assertionSchema || proto.target.schema || undefined
      : undefined;
    if (uniqueKeys) {
      uniqueKeys.forEach(({ uniqueKey }, index) => {
        const uniqueKeyAssertion = this.session
          .assert(
            this.inlineAssertionName(proto.target, `assertions_uniqueKey_${index}`),
            sqlanvil.ActionConfig.AssertionConfig.create({
              filename: proto.fileName,
              project: this.inlineAssertionsProject,
              dataset: this.inlineAssertionsDataset,
            }),
          )
          .query((ctx) =>
            this.session.compilationSql().indexAssertion(ctx.ref(proto.target), uniqueKey),
          );
        if (inheritedProject) {
          uniqueKeyAssertion.setDatabase(inheritedProject);
        }
        if (inheritedDataset) {
          uniqueKeyAssertion.setSchema(inheritedDataset);
        }
        if (proto.tags) {
          uniqueKeyAssertion.tags(proto.tags);
        }
        uniqueKeyAssertion.setParentAction(sqlanvil.Target.create(proto.target));
        if (proto.disabled) {
          uniqueKeyAssertion.disabled();
        }
        this.uniqueKeyAssertions.push(uniqueKeyAssertion);
      });
    }
    // Copy, so nonNull conditions are not appended to an array the user may share across actions
    // (upstream #2424).
    const mergedRowConditions = [...(tableAssertionsConfig.rowConditions || [])];
    if (!!tableAssertionsConfig.nonNull) {
      tableAssertionsConfig.nonNull.forEach((nonNullCol) =>
        mergedRowConditions.push(`${nonNullCol} IS NOT NULL`),
      );
    }
    if (!!mergedRowConditions && mergedRowConditions.length > 0) {
      this.rowConditionsAssertion = this.session
        .assert(
          this.inlineAssertionName(proto.target, "assertions_rowConditions"),
          sqlanvil.ActionConfig.AssertionConfig.create({
            filename: proto.fileName,
            project: this.inlineAssertionsProject,
            dataset: this.inlineAssertionsDataset,
          }),
        )
        .query((ctx) =>
          this.session
            .compilationSql()
            .rowConditionsAssertion(ctx.ref(proto.target), mergedRowConditions),
        );
      if (inheritedProject) {
        this.rowConditionsAssertion.setDatabase(inheritedProject);
      }
      if (inheritedDataset) {
        this.rowConditionsAssertion.setSchema(inheritedDataset);
      }
      this.rowConditionsAssertion.setParentAction(sqlanvil.Target.create(proto.target));
      if (proto.disabled) {
        this.rowConditionsAssertion.disabled();
      }
      if (proto.tags) {
        this.rowConditionsAssertion.tags(proto.tags);
      }
    }
  }

  protected setInlineAssertionsDisabled(disabled: boolean) {
    this.uniqueKeyAssertions.forEach((assertion) => assertion.disabled(disabled));
    this.rowConditionsAssertion?.disabled(disabled);
  }

  protected addInlineAssertionsTags(tags: string | string[]) {
    this.uniqueKeyAssertions.forEach((assertion) => assertion.tags(tags));
    this.rowConditionsAssertion?.tags(tags);
  }

  protected updateInlineAssertionsDatabase(database: string, parentTarget: sqlanvil.ITarget) {
    [...this.uniqueKeyAssertions, this.rowConditionsAssertion]
      .filter(Boolean)
      .forEach((assertion) => {
        if (this.inlineAssertionsFollowActionDatabase()) {
          assertion.database(database);
        }
        assertion.setParentAction(sqlanvil.Target.create(parentTarget));
      });
  }

  protected updateInlineAssertionsSchema(
    schema: string,
    parentTarget: sqlanvil.ITarget,
    parentCanonicalTarget: sqlanvil.ITarget = parentTarget,
  ) {
    const updateAssertion = (assertion: any, suffix: string) => {
      if (this.inlineAssertionsFollowActionSchema()) {
        assertion.schema(schema);
      }
      assertion.setName(
        this.inlineAssertionName(parentTarget, suffix),
        this.inlineAssertionName(parentCanonicalTarget, suffix),
      );
      assertion.setParentAction(sqlanvil.Target.create(parentTarget));
    };
    this.uniqueKeyAssertions.forEach((assertion, index) =>
      updateAssertion(assertion, `assertions_uniqueKey_${index}`),
    );
    if (this.rowConditionsAssertion) {
      updateAssertion(this.rowConditionsAssertion, "assertions_rowConditions");
    }
  }

  private inlineAssertionName(parentTarget: sqlanvil.ITarget, suffix: string): string {
    const assertionPrefix = !!this.session.projectConfig.builtinAssertionNamePrefix
      ? `${this.session.projectConfig.builtinAssertionNamePrefix}_`
      : "";
    // A parent without a dataset gets no dataset prefix, rather than "undefined_" (upstream #2608).
    const targetSchemaPrefix = parentTarget.schema ? `${parentTarget.schema}_` : "";
    // The name embeds the dataset of the parent action, which can contain '.' when it comes from
    // `defaultDataset`. Action names cannot contain '.', so it is replaced with '_' (upstream #2488).
    return `${assertionPrefix}${targetSchemaPrefix}${parentTarget.name}_${suffix}`.replace(
      /\./g,
      "_",
    );
  }

  /**
   * Whether inline assertions should be written to the same dataset as their parent action, i.e.
   * neither an action-level nor a project-level assertion dataset has been configured.
   */
  private inlineAssertionsFollowActionSchema(): boolean {
    return !this.inlineAssertionsDataset && !this.session.projectConfig.assertionSchema;
  }

  /**
   * Whether inline assertions should be written to the same project as their parent action, i.e.
   * no action-level assertion project has been configured.
   */
  private inlineAssertionsFollowActionDatabase(): boolean {
    return !this.inlineAssertionsProject;
  }

  /**
   * Normalizes the legacy config field aliases shared by all actions (`database` -> `project`,
   * `schema` -> `dataset` and `fileName` -> `filename`) on `config` in place, reporting a compile
   * error if both the modern and legacy names are specified in the same config (upstream #2481).
   *
   * @hidden
   */
  protected normalizeLegacyConfigAliases(config: Record<string, any>, fileName?: string) {
    if (!config) {
      return;
    }
    const resolvedFileName = legacyConfigFileName(config, fileName);
    this.resolveLegacyAlias(config, "database", "project", resolvedFileName);
    this.resolveLegacyAlias(config, "schema", "dataset", resolvedFileName);
    this.resolveLegacyAlias(config, "fileName", "filename", resolvedFileName);
  }

  /**
   * Converts the legacy `dependencies` config field (a single dependency or an array of them) to
   * `dependencyTargets` on `config` in place, reporting a compile error if both are specified.
   * Only for actions that can have dependencies.
   *
   * @hidden
   */
  protected normalizeLegacyConfigDependencies(config: Record<string, any>, fileName?: string) {
    if (!config || config.dependencies === undefined) {
      return;
    }
    const resolvedFileName = legacyConfigFileName(config, fileName);
    if (config.dependencyTargets !== undefined) {
      this.session?.compileError(
        new Error(legacyAliasConflictMessage("dependencies", "dependencyTargets")),
        resolvedFileName,
      );
    } else if (config.dependencies === null) {
      // Passed on as is, so that it fails verification the same way a null `dependencyTargets`
      // does.
      config.dependencyTargets = null;
    } else {
      const dependencies = Array.isArray(config.dependencies)
        ? config.dependencies
        : [config.dependencies];
      const dependencyTargets: sqlanvil.ActionConfig.ITarget[] = [];
      dependencies.forEach((dependency: string | object) => {
        try {
          dependencyTargets.push(resolvableAsActionConfigTarget(dependency));
        } catch (e) {
          this.session.compileError(e, resolvedFileName);
        }
      });
      config.dependencyTargets = dependencyTargets;
    }
    delete config.dependencies;
  }

  /**
   * Normalizes legacy inline assertion fields (`database` -> `project`, `schema` -> `dataset`,
   * string `uniqueKey` / `nonNull`, and `string[][]` `uniqueKeys`) on a shallow copy of
   * `assertionsConfig`.
   *
   * @hidden
   */
  protected normalizeInlineAssertionsConfig(
    assertionsConfig: sqlanvil.ActionConfig.ITableAssertionsConfig | Record<string, any>,
    fileName?: string,
  ): sqlanvil.ActionConfig.ITableAssertionsConfig {
    const normalized = normalizeLegacyInlineAssertionShapes(assertionsConfig);
    this.resolveLegacyInlineAssertionsAliases(normalized, fileName);
    return normalized as sqlanvil.ActionConfig.ITableAssertionsConfig;
  }

  /**
   * Normalizes the legacy field aliases (`database` -> `project` and `schema` -> `dataset`) and
   * legacy field shapes of the inline `assertions` block of `config`, replacing the block with a
   * normalized copy. Only for actions that support inline assertions.
   *
   * @hidden
   */
  protected normalizeLegacyConfigInlineAssertions(config: Record<string, any>, fileName?: string) {
    if (!config?.assertions) {
      return;
    }
    config.assertions = this.normalizeInlineAssertionsConfig(
      config.assertions,
      legacyConfigFileName(config, fileName),
    );
  }

  /**
   * Moves the value of `legacyKey` to `modernKey` on `config` in place, reporting a compile error
   * if both keys are present. The check is on presence rather than truthiness, so an empty value
   * under either key still counts as specified.
   *
   * @hidden
   */
  protected resolveLegacyAlias(
    config: Record<string, any>,
    legacyKey: string,
    modernKey: string,
    fileName?: string,
    keyPrefix = "",
  ) {
    if (config[legacyKey] !== undefined) {
      if (config[modernKey] !== undefined) {
        this.session?.compileError(
          new Error(
            legacyAliasConflictMessage(`${keyPrefix}${legacyKey}`, `${keyPrefix}${modernKey}`),
          ),
          fileName,
        );
      } else {
        config[modernKey] = config[legacyKey];
      }
      delete config[legacyKey];
    }
  }

  private resolveLegacyInlineAssertionsAliases(
    assertionsConfig: Record<string, any>,
    fileName?: string,
  ) {
    this.resolveLegacyAlias(assertionsConfig, "database", "project", fileName, "assertions.");
    this.resolveLegacyAlias(assertionsConfig, "schema", "dataset", fileName, "assertions.");
  }

  /**
   * Validates an action target.
   *
   * All checks only apply to values set explicitly on the action (in its config, or through
   * `.database()` / `.schema()`). Defaults from workflow settings (`defaultProject`,
   * `defaultDataset`, `defaultAssertionDataset`) are not checked here (upstream #2488).
   *
   * Errors are always reported against the resolved target.
   */
  private validateTarget(
    targetFromConfig: sqlanvil.Target,
    target: sqlanvil.Target,
    fileName: string,
    fields: TargetField[] = ["name", "schema", "database"],
  ) {
    if (fields.includes("name") && (targetFromConfig.name || "").includes(".")) {
      this.session.compileError(
        new Error("Action target names cannot include '.'"),
        fileName,
        target,
      );
    }
    if (fields.includes("schema") && (targetFromConfig.schema || "").includes(".")) {
      this.session.compileError(
        new Error("Action target datasets cannot include '.'"),
        fileName,
        target,
      );
    }
    if (!fields.includes("database")) {
      return;
    }
    const project = targetFromConfig.database || "";
    if (hasInvalidProjectColonUsage(project)) {
      this.session.compileError(
        new Error(
          "Action target projects with ':' must follow '<domain>:<project>' with non-empty segments",
        ),
        fileName,
        target,
      );
      return;
    }
    // A domain-scoped project (`example.com:my-project`) has dots in its domain part only.
    if (stripProjectDomainPrefix(project).includes(".")) {
      this.session.compileError(
        new Error("Action target projects cannot include '.'"),
        fileName,
        target,
      );
    }
  }
}
