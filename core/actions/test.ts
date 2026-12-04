import { verifyObjectMatchesProto, VerifyProtoErrorBehaviour } from "sa/common/protos";
import { ActionBuilder, INamedConfig, TableType } from "sa/core/actions";
import { IncrementalTable } from "sa/core/actions/incremental_table";
import { Table } from "sa/core/actions/table";
import { View } from "sa/core/actions/view";
import { Contextable, IActionContext, ITableContext, Resolvable } from "sa/core/contextables";
import { Session } from "sa/core/session";
import { targetAsReadableString, targetStringifier } from "sa/core/targets";
import {
  ambiguousActionNameMsg,
  checkExcessProperties,
  resolvableAsTarget,
  strictKeysOf,
  stringifyResolvable,
  toResolvable,
} from "sa/core/utils";
import { sqlanvil } from "sa/protos/ts";

/**
 * Configuration options for unit tests.
 *
 * <!-- In v4, this could be replaced with a proto definition, similar to other actions. -->
 */
export interface ITestConfig extends INamedConfig {
  /**
   * The dataset that this unit test tests.
   */
  dataset?: Resolvable;

  /** Name of this action. */
  name?: string;

  /** Path to the source file that the contents of the action is loaded from. */
  filename?: string;

  /** Tags for this test action. */
  tags?: string[];
}

/** @hidden */
const ITestConfigProperties = strictKeysOf<ITestConfig>()([
  "type",
  "dataset",
  "name",
  "filename",
  "tags",
]);

/**
 * sqlanvil test actions can be used to write unit tests for your generated SQL
 *
 * You can create unit tests in the following ways.
 *
 * **Using a SQLX file:**
 *
 * ```sql
 * -- definitions/name.sqlx
 * config {
 *   type: "test"
 * }
 *
 * input "foo" {
 *   SELECT 1 AS bar
 * }
 *
 * SELECT 1 AS bar
 * ```
 *
 * **Using the Javascript API:**
 *
 * ```js
 * // definitions/file.js
 * test("name")
 *   .input("sample_data", `SELECT 1 AS bar`)
 *   .expect(`SELECT 1 AS bar`);
 *
 * publish("sample_data", { type: "table" }).query("SELECT 1 AS bar")
 * ```
 *
 * Tests can target `table`, `view` and `incremental` datasets. For an `incremental` dataset, the
 * test runs its query with `incremental()` set to `false`, which is the full-refresh `SELECT`; the
 * incremental branch, the `incremental_where` predicate and the insert/merge aren't tested. Refs in
 * either argument of `when(incremental(), ...)` still need an `input`, because JavaScript evaluates
 * both arguments.
 *
 * In any test, pre/post operations aren't run and `self()`, `name()`, `schema()` and `database()`
 * return empty strings. Datasets that use JiT compilation, or that define no query, can't be
 * tested.
 *
 * Note: When using the Javascript API, methods in this class can be accessed by the returned value.
 * This is where `input` and `expect` come from.
 *
 * **Naming the test:**
 *
 * By default a test in a SQLX file is named after its file: `definitions/name.sqlx` creates a test
 * called `name`. Set `name` in the config to override that. A test creates nothing in the warehouse,
 * so the name is only its label: `sqlanvil test` reports each result as `<name>: passed` or
 * `<name>: failed`. The action under test is set by `dataset`, not by the name:
 *
 * ```sql
 * -- definitions/tests/sample_data.sqlx
 * config {
 *   type: "test",
 *   dataset: "sample_data",
 *   name: "sample_data_returns_one"
 * }
 *
 * SELECT 1 AS bar
 * ```
 *
 * In the Javascript API the name is the first argument to `test()`.
 */
export class Test extends ActionBuilder<sqlanvil.Test> {
  /** @hidden Hold a reference to the Session instance. */
  public session: Session;

  /** @hidden We delay contextification until the final compile step, so hold these here for now. */
  public contextableInputs = new Map<string, Contextable<IActionContext, string>>();
  private contextableQuery: Contextable<IActionContext, string>;
  private testTarget: sqlanvil.ITarget;

  /**
   * @hidden Stores the generated proto for the compiled graph.
   */
  private proto = sqlanvil.Test.create();

  /** @hidden */
  constructor(session?: Session, config?: ITestConfig) {
    super(session);
    this.session = session;

    if (config) {
      this.config(config);
    }
  }

  /** @hidden */
  public config(config: ITestConfig) {
    checkExcessProperties(
      (e: Error) => this.session.compileError(e),
      config,
      ITestConfigProperties,
      "test config",
    );
    if (config.name) {
      this.proto.name = config.name;
    }
    if (config.dataset) {
      // Determine target from the parent dataset name
      this.testTarget = sqlanvil.Target.create(
        this.applySessionToTarget(
          resolvableAsTarget(toResolvable(config.dataset)),
          this.session.projectConfig,
        ),
      );
      const canonicalTestTarget = sqlanvil.Target.create(
        this.applySessionToTarget(
          resolvableAsTarget(toResolvable(config.dataset)),
          this.session.canonicalProjectConfig,
        ),
      );

      // Set the target as the test name, with the tested action database and schema.
      this.proto.target = overrideTargetWithNewName(this.testTarget, this.proto.name);
      this.proto.canonicalTarget = overrideTargetWithNewName(canonicalTestTarget, this.proto.name);
    }
    if (config.filename) {
      this.proto.fileName = config.filename;
    }
    if (config.tags) {
      this.proto.tags = config.tags;
    }
    return this;
  }

  /**
   * Sets the schema (BigQuery dataset / Postgres schema) in which to create the output of this
   * action.
   */
  public dataset(ref: Resolvable) {
    this.config({ dataset: ref });
    return this;
  }

  /**
   * Sets the input query to unit test against.
   */
  public input(refName: string | string[], contextableQuery: Contextable<IActionContext, string>) {
    this.contextableInputs.set(
      targetStringifier.stringify(resolvableAsTarget(toResolvable(refName))),
      contextableQuery,
    );
    return this;
  }

  /**
   * Sets the expected output of the query to being tested against.
   */
  public expect(contextableQuery: Contextable<IActionContext, string>) {
    this.contextableQuery = contextableQuery;
    return this;
  }

  /** @hidden */
  public getFileName(): string {
    return this.proto.fileName;
  }

  /** @hidden */
  public getTarget(): sqlanvil.Target {
    return sqlanvil.Target.create(this.proto.target);
  }

  public getTestTarget(): sqlanvil.Target {
    return sqlanvil.Target.create(this.testTarget);
  }

  public setFilename(filename: string) {
    this.proto.fileName = filename;
  }

  /** @hidden */
  public compile() {
    const testContext = new TestContext(this);
    if (!this.testTarget) {
      this.session.compileError(
        new Error("Tests must operate upon a specified dataset."),
        this.proto.fileName,
      );
      return this.proto;
    } else {
      const allResolved = this.session.indexedActions.find(this.testTarget);
      if (allResolved.length > 1) {
        this.session.compileError(
          new Error(ambiguousActionNameMsg(this.testTarget, allResolved)),
          this.proto.fileName,
        );
        return this.proto;
      }
      const dataset = allResolved.length > 0 ? allResolved[0] : undefined;
      if (!(
        dataset &&
        (dataset instanceof Table || dataset instanceof View || dataset instanceof IncrementalTable)
      )) {
        this.session.compileError(
          new Error(`Dataset ${stringifyResolvable(this.testTarget)} could not be found.`),
          this.proto.fileName,
        );
        return this.proto;
      } else if (dataset.contextableQuery == null) {
        // JiT datasets (and datasets without a query) have no query to test.
        this.session.compileError(
          new Error(
            `Dataset ${targetAsReadableString(dataset.getTarget())} has no query to test. ` +
              `Datasets that use JiT compilation, or that define no query, can't be tested.`,
          ),
          this.proto.fileName,
        );
        return this.proto;
      } else {
        // For incremental tables this exercises the non-incremental (create) form of the
        // query: RefReplacingContext.incremental() returns false, so `when(incremental())`
        // clauses resolve to their false branch — a unit test verifies the full-refresh
        // SELECT logic, with ref()/resolve() replaced by the provided inputs.
        const refReplacingContext = new RefReplacingContext(testContext);
        this.proto.testQuery = refReplacingContext.apply(dataset.contextableQuery);
      }
    }
    this.proto.expectedOutputQuery = testContext.apply(this.contextableQuery);

    // Check if the test query and expected output query are non-empty.
    if (!this.proto.testQuery.trim()) {
      this.session.compileError(new Error("Test query is empty."), this.proto.fileName);
    }
    if (!this.proto.expectedOutputQuery.trim()) {
      this.session.compileError(new Error("Expected query is empty."), this.proto.fileName);
    }

    return verifyObjectMatchesProto(
      sqlanvil.Test,
      this.proto,
      VerifyProtoErrorBehaviour.SUGGEST_REPORTING_TO_DATAFORM_TEAM,
    );
  }
}

/** @hidden */
export class TestContext {
  public readonly test: Test;
  constructor(test: Test) {
    this.test = test;
  }

  public apply<T>(value: Contextable<IActionContext, T>): T {
    if (typeof value === "function") {
      return (value as any)(this);
    } else {
      return value;
    }
  }
}

/** @hidden */
class RefReplacingContext implements ITableContext {
  private readonly testContext: TestContext;

  constructor(testContext: TestContext) {
    this.testContext = testContext;
  }

  public ref(ref: Resolvable | string[], ...rest: string[]) {
    return this.resolve(ref, ...rest);
  }

  public resolve(ref: Resolvable | string[], ...rest: string[]) {
    const target = resolvableAsTarget(toResolvable(ref, rest));
    if (!this.testContext.test.contextableInputs.has(targetStringifier.stringify(target))) {
      this.testContext.test.session.compileError(
        new Error(
          `Input for dataset "${JSON.stringify(
            target,
          )}" has not been provided. Provided inputs: ${Array.from(
            this.testContext.test.contextableInputs.keys(),
          ).map((providedTarget) => JSON.stringify(providedTarget))}`,
        ),
      );
      return "";
    }
    return `(${this.testContext.apply(
      this.testContext.test.contextableInputs.get(targetStringifier.stringify(target)),
    )})`;
  }

  public apply<T>(value: Contextable<ITableContext, T>): T {
    if (typeof value === "function") {
      return (value as any)(this);
    } else {
      return value;
    }
  }

  public config(config: any) {
    return "";
  }

  public self() {
    return "";
  }

  public name() {
    return "";
  }

  public type(type: TableType) {
    return "";
  }

  public schema() {
    return "";
  }

  public database() {
    return "";
  }

  public where(where: Contextable<ITableContext, string>) {
    return "";
  }

  public when(cond: boolean, trueCase: string, falseCase: string = "") {
    return cond ? trueCase : falseCase;
  }

  public incremental() {
    return false;
  }

  public preOps(statement: Contextable<ITableContext, string | string[]>) {
    return "";
  }

  public postOps(statement: Contextable<ITableContext, string | string[]>) {
    return "";
  }

  public disabled() {
    return "";
  }

  public dependencies(name: string) {
    return "";
  }

  public tags(tags: string[]) {
    return "";
  }
}

function overrideTargetWithNewName(target: sqlanvil.ITarget, testName: string): sqlanvil.Target {
  return sqlanvil.Target.create({
    database: target.database,
    schema: target.schema,
    name: testName,
  });
}
