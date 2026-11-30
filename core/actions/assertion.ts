import { verifyObjectMatchesProto, VerifyProtoErrorBehaviour } from "sa/common/protos";
import { ActionBuilder } from "sa/core/actions";
import { IActionContext, JitContextable, Resolvable } from "sa/core/contextables";
import * as Path from "sa/core/path";
import { Session } from "sa/core/session";
import {
  actionConfigToCompiledGraphTarget,
  configTargetToCompiledGraphTarget,
  requireActionsConfigFile,
  resolvableAsTarget,
  rejectJitCompilation,
  resolveActionsConfigFilename,
  toResolvable,
  validateQueryString,
} from "sa/core/utils";
import { sqlanvil } from "sa/protos/ts";

/**
 * @hidden
 * @deprecated
 * This maintains backwards compatability with older versions.
 * Consider breaking backwards compatability of these in v4.
 */
interface ILegacyAssertionConfig extends sqlanvil.ActionConfig.AssertionConfig {
  dependencies: Resolvable[];
  database: string;
  schema: string;
  fileName: string;
  type: string;
}

/** @hidden */
export type AContextable<T> = T | ((ctx: AssertionContext) => T);

/** JiT compilation stage result for assertions. */
export type JitAssertionResult = string | { query: string };

/**
 * An assertion is a data quality test query that finds rows that violate one or more conditions
 * specified in the query. If the query returns any rows, the assertion fails.
 *
 * You can create assertions in the following ways. Available config options are defined in
 * [AssertionConfig](configs#sqlanvil-ActionConfig-AssertionConfig), and are shared across all the
 * following ways of creating assertions.
 *
 * **Using a SQLX file:**
 *
 * ```sql
 * -- definitions/name.sqlx
 * config {
 *   type: "assertion"
 * }
 * SELECT * FROM table WHERE a IS NULL
 * ```
 *
 * **Using built-in assertions in the config block of a table:**
 *
 * See [TableConfig.assertions](configs#sqlanvil-ActionConfig-TableConfig)
 *
 * **Using action configs files:**
 *
 * ```yaml
 * # definitions/actions.yaml
 * actions:
 * - assertion:
 *   filename: name.sql
 * ```
 *
 * ```sql
 * -- definitions/name.sql
 * SELECT * FROM table WHERE a IS NULL
 * ```
 *
 * **Using the Javascript API:**
 *
 * ```js
 * // definitions/file.js
 * assert("name").query("SELECT * FROM table WHERE a IS NULL")
 * ```
 *
 * Note: When using the Javascript API, methods in this class can be accessed by the returned value.
 * This is where `query` comes from.
 *
 * **Naming the assertion:**
 *
 * By default an assertion is named after its file: `definitions/name.sqlx` creates an assertion
 * called `name` in your assertion schema. Set `name` in the config to override that. Other actions
 * then refer to it by the new name, for example in `dependencies`:
 *
 * ```sql
 * -- definitions/checks/nulls.sqlx
 * config {
 *   type: "assertion",
 *   name: "orders_no_null_ids"
 * }
 * SELECT * FROM table WHERE a IS NULL
 * ```
 *
 * `name` works the same way next to `filename` in an action configs file. In the Javascript API
 * the name is the first argument.
 */
export class Assertion extends ActionBuilder<sqlanvil.Assertion> {
  /** @hidden Hold a reference to the Session instance. */
  public session: Session;

  /**
   * @hidden Stores the generated proto for the compiled graph.
   */
  private proto = sqlanvil.Assertion.create();

  /** @hidden We delay contextification until the final compile step, so hold these here for now. */
  private contextableQuery: AContextable<string>;

  /** @hidden */
  private contextableJitCode: JitContextable<AssertionContext, JitAssertionResult> | undefined;

  /** @hidden */
  constructor(session?: Session, unverifiedConfig?: any, configPath?: string) {
    super(session);
    this.session = session;

    if (!unverifiedConfig) {
      return;
    }

    const config = this.verifyConfig(unverifiedConfig);

    if (!config.name) {
      config.name = Path.basename(config.filename);
    }
    const target = actionConfigToCompiledGraphTarget(config);
    this.proto.target = this.applySessionToTarget(target, session.projectConfig, config.filename, {
      validateTarget: true,
      // `project` and `dataset` are validated by `.database()` and `.schema()` below.
      validateFields: ["name"],
      useDefaultAssertionDataset: true,
    });
    this.proto.canonicalTarget = this.applySessionToTarget(
      target,
      session.canonicalProjectConfig,
      undefined,
      { validateTarget: false, useDefaultAssertionDataset: true },
    );

    if (configPath) {
      config.filename = resolveActionsConfigFilename(config.filename, configPath);
      this.query(requireActionsConfigFile(config.filename, session, "sql").query);
    }

    if (config.dependencyTargets) {
      this.dependencies(
        config.dependencyTargets.map((dependencyTarget) =>
          configTargetToCompiledGraphTarget(sqlanvil.ActionConfig.Target.create(dependencyTarget)),
        ),
      );
    }
    if (config.hermetic) {
      this.hermetic(config.hermetic);
    }
    if (config.disabled || session.projectConfig.disableAssertions) {
      this.disabled();
    }
    if (config.tags) {
      this.tags(config.tags);
    }
    if (config.description) {
      this.description(config.description);
    }
    if (config.project) {
      this.database(config.project);
    }
    if (config.dataset) {
      this.schema(config.dataset);
    }
    if (config.filename) {
      this.proto.fileName = config.filename;
    }
    if (config.reservation) {
      if (!this.proto.actionDescriptor) {
        this.proto.actionDescriptor = {};
      }
      this.proto.actionDescriptor.reservation = config.reservation;
    }
    if (config.metadata) {
      if (!this.proto.actionDescriptor) {
        this.proto.actionDescriptor = {};
      }
      this.proto.actionDescriptor.metadata = config.metadata;
    }
    return this;
  }

  /**
   * Sets the query to be run by the assertion.
   */
  public query(query: AContextable<string>) {
    this.contextableQuery = query;
    return this;
  }

  public jitCode(jitCode: JitContextable<AssertionContext, JitAssertionResult>) {
    if (!this.proto.actionDescriptor) {
      this.proto.actionDescriptor = {};
    }
    this.proto.actionDescriptor.compilationMode =
      sqlanvil.ActionCompilationMode.ACTION_COMPILATION_MODE_JIT;
    this.contextableJitCode = jitCode;
    return this;
  }

  /**
   * @deprecated Deprecated in favor of
   * [AssertionConfig.dependencies](configs#sqlanvil-ActionConfig-AssertionConfig).
   *
   * Sets dependencies of the assertion.
   */
  public dependencies(value: Resolvable | Resolvable[]) {
    const newDependencies = Array.isArray(value) ? value : [value];
    newDependencies.forEach((resolvable) => {
      const resolvableTarget = resolvableAsTarget(resolvable);
      this.session.actionAssertionMap.set(resolvableTarget, this);
      this.proto.dependencyTargets.push(resolvableTarget);
    });
    return this;
  }

  /**
   * @deprecated Deprecated in favor of
   * [AssertionConfig.hermetic](configs#sqlanvil-ActionConfig-AssertionConfig).
   *
   * If true, this indicates that the action only depends on data from explicitly-declared
   * dependencies. Otherwise if false, it indicates that the action depends on data from a source
   * which has not been declared as a dependency.
   */
  public hermetic(hermetic: boolean) {
    this.proto.hermeticity = hermetic
      ? sqlanvil.ActionHermeticity.HERMETIC
      : sqlanvil.ActionHermeticity.NON_HERMETIC;
  }

  /**
   * @deprecated Deprecated in favor of
   * [AssertionConfig.disabled](configs#sqlanvil-ActionConfig-AssertionConfig).
   *
   * If called with `true`, this action is not executed. The action can still be depended upon.
   * Useful for temporarily turning off broken actions.
   */
  public disabled(disabled = true) {
    this.proto.disabled = disabled;
    return this;
  }

  /**
   * @deprecated Deprecated in favor of
   * [AssertionConfig.tags](configs#sqlanvil-ActionConfig-AssertionConfig).
   *
   * Sets a list of user-defined tags applied to this action.
   */
  public tags(value: string | string[]) {
    const newTags = typeof value === "string" ? [value] : value;
    newTags.forEach((t) => {
      if (this.proto.tags.indexOf(t) < 0) {
        this.proto.tags.push(t);
      }
    });
    return this;
  }

  /**
   * @deprecated Deprecated in favor of
   * [AssertionConfig.description](configs#sqlanvil-ActionConfig-AssertionConfig).
   *
   * Sets the description of this assertion.
   */
  public description(description: string) {
    this.proto.actionDescriptor = { description };
    return this;
  }

  /**
   * @deprecated Deprecated in favor of
   * [AssertionConfig.project](configs#sqlanvil-ActionConfig-AssertionConfig).
   *
   * Sets the database in which to create the corresponding view for this assertion. For BigQuery
   * targets this is the Google Cloud project ID; for Postgres/Supabase targets this is the database
   * name configured in `workflow_settings.yaml`.
   */
  public database(database: string) {
    this.proto.target = this.applySessionToTarget(
      sqlanvil.Target.create({ ...this.proto.target, database }),
      this.session.projectConfig,
      this.proto.fileName,
      { validateTarget: true, validateFields: ["database"], useDefaultAssertionDataset: true },
    );
    return this;
  }

  /**
   * @deprecated Deprecated in favor of
   * [AssertionConfig.dataset](configs#sqlanvil-ActionConfig-AssertionConfig).
   *
   * Sets the schema in which to create the corresponding view for this assertion. For BigQuery
   * targets this is the dataset name; for Postgres/Supabase targets this is the schema name
   * (e.g. `public`).
   */
  public schema(schema: string) {
    this.proto.target = this.applySessionToTarget(
      sqlanvil.Target.create({ ...this.proto.target, schema }),
      this.session.projectConfig,
      this.proto.fileName,
      { validateTarget: true, validateFields: ["schema"], useDefaultAssertionDataset: true },
    );
    return this;
  }

  /** @hidden */
  public getFileName() {
    return this.proto.fileName;
  }

  /** @hidden */
  public getTarget() {
    return sqlanvil.Target.create(this.proto.target);
  }

  /** @hidden */
  public getParentAction() {
    return sqlanvil.Target.create(this.proto.parentAction);
  }

  /** @hidden */
  public setName(name: string) {
    this.proto.target = sqlanvil.Target.create({ ...this.proto.target, name });
  }

  /** @hidden */
  public setDatabase(database: string) {
    this.proto.target = sqlanvil.Target.create({ ...this.proto.target, database });
    this.proto.canonicalTarget = sqlanvil.Target.create({
      ...this.proto.canonicalTarget,
      database,
    });
  }

  /** @hidden */
  public setSchema(schema: string) {
    this.proto.target = sqlanvil.Target.create({ ...this.proto.target, schema });
    this.proto.canonicalTarget = sqlanvil.Target.create({ ...this.proto.canonicalTarget, schema });
  }

  /** @hidden */
  public setParentAction(target: sqlanvil.Target) {
    this.proto.parentAction = target;
  }

  /** @hidden */
  public compile() {
    const context = new AssertionContext(this);

    if (this.contextableJitCode && this.contextableQuery) {
      this.session.compileError(
        new Error("Assertion may set either .jitCode() or .query(), but not both."),
        this.proto.fileName,
        this.proto.target,
      );
      return this.proto;
    }

    if (this.contextableJitCode) {
      rejectJitCompilation("Assertion .jitCode()");
    } else {
      this.proto.query = context.apply(this.contextableQuery);
      validateQueryString(this.session, this.proto.query, this.proto.fileName);
    }

    return verifyObjectMatchesProto(
      sqlanvil.Assertion,
      this.proto,
      VerifyProtoErrorBehaviour.SUGGEST_REPORTING_TO_DATAFORM_TEAM,
    );
  }

  /**
   * @hidden Verify config checks that the constructor provided config matches the expected proto
   * structure, or the previously accepted legacy structure. If the legacy structure is used, it is
   * converted to the new structure.
   */
  private verifyConfig(
    unverifiedConfig: ILegacyAssertionConfig,
  ): sqlanvil.ActionConfig.AssertionConfig {
    this.normalizeLegacyConfigDependencies(unverifiedConfig);
    this.normalizeLegacyConfigAliases(unverifiedConfig);

    if (unverifiedConfig.type) {
      delete unverifiedConfig.type;
    }

    return verifyObjectMatchesProto(
      sqlanvil.ActionConfig.AssertionConfig,
      unverifiedConfig,
      VerifyProtoErrorBehaviour.SHOW_DOCS_LINK,
    );
  }
}

/**
 * @hidden
 */
export class AssertionContext implements IActionContext {
  private assertion?: Assertion;

  constructor(assertion: Assertion) {
    this.assertion = assertion;
  }

  public self(): string {
    return this.resolve(this.assertion.getTarget());
  }

  public name(): string {
    return this.assertion.session.finalizeName(this.assertion.getTarget().name);
  }

  public ref(ref: Resolvable | string[], ...rest: string[]) {
    ref = toResolvable(ref, rest);
    if (!resolvableAsTarget(ref)) {
      this.assertion.session.compileError(new Error(`Action name is not specified`));
      return "";
    }
    this.assertion.dependencies(ref);
    return this.resolve(ref);
  }

  public resolve(ref: Resolvable | string[], ...rest: string[]) {
    return this.assertion.session.resolve(ref, ...rest);
  }

  public schema(): string {
    return this.assertion.session.finalizeSchema(this.assertion.getTarget().schema);
  }

  public database(): string {
    if (!this.assertion.getTarget().database) {
      this.assertion.session.compileError(
        new Error(`Warehouse does not support multiple databases`),
      );
      return "";
    }

    return this.assertion.session.finalizeDatabase(this.assertion.getTarget().database);
  }

  public dependencies(name: Resolvable | Resolvable[]) {
    this.assertion.dependencies(name);
    return "";
  }

  public tags(name: string | string[]) {
    this.assertion.tags(name);
    return "";
  }

  public when(cond: boolean, trueCase: string, falseCase: string = "") {
    return cond ? trueCase : falseCase;
  }

  public apply<T>(value: AContextable<T>): T {
    if (typeof value === "function") {
      return (value as any)(this);
    } else {
      return value;
    }
  }
}
