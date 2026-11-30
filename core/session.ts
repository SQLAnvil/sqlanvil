import { default as TarjanGraphConstructor, Graph as TarjanGraph } from "tarjan-graph";

import {
  encode64,
  unknownToValue,
  verifyObjectMatchesProto,
  VerifyProtoErrorBehaviour,
} from "sa/common/protos";
import {
  Action,
  ActionProto,
  ILegacyTableConfig,
  TableType,
  RlsPolicy,
  IRlsPolicyConfig,
  RealtimePublication,
  IRealtimePublicationConfig,
  Wrapper,
  IWrapperConfig,
  ForeignTable,
  IForeignTableConfig,
  VectorIndex,
  IVectorIndexConfig,
} from "sa/core/actions";
import { AContextable, Assertion, AssertionContext } from "sa/core/actions/assertion";
import { DataPreparation, DataPreparationContext } from "sa/core/actions/data_preparation";
import { Declaration } from "sa/core/actions/declaration";
import { Export } from "sa/core/actions/export";
import { Extract } from "sa/core/actions/extract";
import { Import } from "sa/core/actions/import";
import { IncrementalTable } from "sa/core/actions/incremental_table";
import { Notebook } from "sa/core/actions/notebook";
import { Operation, OperationContext } from "sa/core/actions/operation";
import { Script } from "sa/core/actions/script";
import { Table, TableContext } from "sa/core/actions/table";
import { Test } from "sa/core/actions/test";
import { View } from "sa/core/actions/view";
import { CompilationSql } from "sa/core/compilation_sql";
import { Contextable, IActionContext, ITableContext, Resolvable } from "sa/core/contextables";
import * as Path from "sa/core/path";
import { targetAsReadableString, targetStringifier } from "sa/core/targets";
import * as utils from "sa/core/utils";
import { ResolvableMap, toResolvable } from "sa/core/utils";
import { version as sqlanvilCoreVersion } from "sa/core/version";
import { sqlanvil, google } from "sa/protos/ts";

const DEFAULT_CONFIG = {
  defaultSchema: "sqlanvil",
  assertionSchema: "sqlanvil_assertions",
};

/**
 * Contains methods that are published globally, so can be invoked anywhere in the `/definitions`
 * folder of a sqlanvil project.
 */
export class Session {
  public rootDir: string;

  /**
   * Stores the sqlanvil project configuration of the current sqlanvil project. Can be accessed via
   * the `sqlanvil` global variable.
   *
   * Example:
   *
   * ```js
   * sqlanvil.projectConfig.vars.myVariableName === "myVariableValue"
   * ```
   */
  public projectConfig: sqlanvil.ProjectConfig;
  // The canonical project config contains the project config before schema and database overrides.
  public canonicalProjectConfig: sqlanvil.ProjectConfig;

  public actions: Action[];
  public foreignServers: Set<string>;
  public indexedActions: ResolvableMap<Action>;

  // Tests need to be resolved after config is applied, which is why we keep them separate from other actions.
  public tests: Action[];

  // This map holds information about what assertions are dependent
  // upon a certain action in our actions list. We use this later to resolve dependencies.
  public actionAssertionMap = new ResolvableMap<Action>();

  public graphErrors: sqlanvil.IGraphErrors;

  // jit_context.data, avilable at jit stage.
  public jitContextData: google.protobuf.Struct | undefined;

  // The file of the action currently being compiled by compileGraphChunk.
  // Populated only while an action's callback is running so that errors raised
  // from user code (e.g. failed refs) can be attributed without relying on
  // getCallerFile().
  // (upstream #2271).
  private currentActionFile: string | undefined;

  constructor(
    rootDir?: string,
    projectConfig?: sqlanvil.ProjectConfig,
    originalProjectConfig?: sqlanvil.ProjectConfig,
  ) {
    this.init(rootDir, projectConfig, originalProjectConfig);
  }

  public init(
    rootDir: string,
    projectConfig?: sqlanvil.ProjectConfig,
    originalProjectConfig?: sqlanvil.ProjectConfig,
  ) {
    this.rootDir = rootDir;
    this.projectConfig = sqlanvil.ProjectConfig.create(projectConfig || DEFAULT_CONFIG);
    this.canonicalProjectConfig = getCanonicalProjectConfig(
      sqlanvil.ProjectConfig.create(originalProjectConfig || projectConfig || DEFAULT_CONFIG),
    );
    this.actions = [];
    this.foreignServers = new Set();
    this.tests = [];
    this.graphErrors = { compilationErrors: [] };
    this.jitContextData = new google.protobuf.Struct();
  }

  public compilationSql(): CompilationSql {
    return new CompilationSql(this.projectConfig, sqlanvilCoreVersion);
  }

  public getContents(filePath: string): string {
    const callerFile = utils.getCallerFile(this.rootDir);
    const callerDir = Path.dirName(callerFile);
    const rootDir = Path.toPosixPath(this.rootDir);
    // Keep the root's leading slashes verbatim: "/" for POSIX, "//" for UNC (\\server\share) and
    // none for drive-letter paths (C:/...). Path.join and Path.normalize strip them.
    const rootPrefix = /^\/*/.exec(rootDir)[0];
    const absolutePath =
      rootPrefix + Path.normalize(Path.join(rootDir.slice(rootPrefix.length), callerDir, filePath));

    if (!Path.startsWithPath(absolutePath, rootDir)) {
      throw new Error(`Cannot read "${filePath}": path resolves outside the project directory.`);
    }

    let module: any;
    try {
      module = utils.nativeRequire(absolutePath);
    } catch {
      throw new Error(`Cannot read "${filePath}": file not found.`);
    }

    if (!module || typeof module.contents !== "string") {
      throw new Error(`Cannot read "${filePath}": only .md files are supported.`);
    }
    return module.contents;
  }

  public sqlxAction(actionOptions: {
    // sqlxConfig has type any here because any object can be passed in from the compiler - the
    // structure of it is verified at later steps.
    sqlxConfig: any;
    sqlStatementCount: number;
    sqlContextable: (
      ctx:
        | TableContext
        | AssertionContext
        | OperationContext
        | DataPreparationContext
        | IActionContext,
    ) => string[];
    incrementalWhereContextable: (ctx: ITableContext) => string;
    preOperationsContextable: (ctx: ITableContext) => string[];
    postOperationsContextable: (ctx: ITableContext) => string[];
    inputContextables: [
      {
        refName: string[];
        contextable: (ctx: IActionContext) => string;
      },
    ];
  }) {
    const { sqlxConfig } = actionOptions;
    const actionType = sqlxConfig.hasOwnProperty("type") ? sqlxConfig.type : "operations";
    if (actionOptions.sqlStatementCount > 1 && actionType !== "operations") {
      this.compileError(
        "Actions may only contain more than one SQL statement if they are of type 'operations'.",
      );
    }
    if (sqlxConfig.hasOwnProperty("protected") && actionType !== "incremental") {
      this.compileError(
        "Actions may only specify 'protected: true' if they are of type 'incremental'.",
      );
    }
    if (actionOptions.incrementalWhereContextable && actionType !== "incremental") {
      this.compileError(
        "Actions may only include incremental_where if they are of type 'incremental'.",
      );
    }
    if (actionOptions.inputContextables.length > 0 && actionType !== "test") {
      this.compileError("Actions may only include input blocks if they are of type 'test'.");
    }
    if (actionOptions.preOperationsContextable && !definesDataset(actionType)) {
      this.compileError("Actions may only include pre_operations if they create a dataset.");
    }
    if (actionOptions.postOperationsContextable && !definesDataset(actionType)) {
      this.compileError("Actions may only include post_operations if they create a dataset.");
    }

    if (!sqlxConfig.filename && !sqlxConfig.fileName) {
      sqlxConfig.filename = utils.getCallerFile(this.rootDir);
    }

    switch (actionType) {
      case "view":
        const view = new View(this, sqlxConfig).query(
          (ctx) => actionOptions.sqlContextable(ctx)[0],
        );
        if (actionOptions.incrementalWhereContextable) {
          view.where(actionOptions.incrementalWhereContextable);
        }
        if (actionOptions.preOperationsContextable) {
          view.preOps(actionOptions.preOperationsContextable);
        }
        if (actionOptions.postOperationsContextable) {
          view.postOps(actionOptions.postOperationsContextable);
        }
        this.actions.push(view);
        break;
      case "incremental":
        const incrementalTable = new IncrementalTable(this, sqlxConfig).query(
          (ctx) => actionOptions.sqlContextable(ctx)[0],
        );
        if (actionOptions.incrementalWhereContextable) {
          incrementalTable.where(actionOptions.incrementalWhereContextable);
        }
        if (actionOptions.preOperationsContextable) {
          incrementalTable.preOps(actionOptions.preOperationsContextable);
        }
        if (actionOptions.postOperationsContextable) {
          incrementalTable.postOps(actionOptions.postOperationsContextable);
        }
        this.actions.push(incrementalTable);
        break;
      case "table":
        const table = new Table(this, sqlxConfig).query(
          (ctx) => actionOptions.sqlContextable(ctx)[0],
        );
        if (actionOptions.incrementalWhereContextable) {
          table.where(actionOptions.incrementalWhereContextable);
        }
        if (actionOptions.preOperationsContextable) {
          table.preOps(actionOptions.preOperationsContextable);
        }
        if (actionOptions.postOperationsContextable) {
          table.postOps(actionOptions.postOperationsContextable);
        }
        this.actions.push(table);
        break;
      case "assertion":
        this.actions.push(
          new Assertion(this, sqlxConfig).query((ctx) => actionOptions.sqlContextable(ctx)[0]),
        );
        break;
      case "dataPreparation":
        const dataPreparation = new DataPreparation(this, sqlxConfig).query(
          (ctx) => actionOptions.sqlContextable(ctx)[0],
        );
        this.actions.push(dataPreparation);
        break;
      case "operations":
        this.actions.push(new Operation(this, sqlxConfig).queries(actionOptions.sqlContextable));
        break;
      case "export":
        this.actions.push(
          new Export(this, sqlxConfig).query((ctx) => actionOptions.sqlContextable(ctx)[0]),
        );
        break;
      case "import":
        this.actions.push(new Import(this, sqlxConfig));
        break;
      case "declaration":
        this.declare(sqlxConfig);
        break;
      case "test":
        const testCase = this.test(sqlxConfig.name)
          .config(sqlxConfig)
          .expect((ctx) => actionOptions.sqlContextable(ctx)[0]);
        actionOptions.inputContextables.forEach(({ refName, contextable }) => {
          testCase.input(refName, contextable);
        });
        break;
      default:
        throw new Error(`Unrecognized action type: ${sqlxConfig.type}`);
    }
  }

  /**
   * Finds actions matching a (possibly partially-qualified) reference. When the reference is
   * ambiguous, prefers the single candidate in the default database/schema (for qualification
   * levels the reference omits); if no single candidate stands out, returns all matches so the
   * ambiguity error can list them.
   */
  private findActions(refTarget: sqlanvil.ITarget): Action[] {
    const found = this.indexedActions.find(refTarget);
    if (found.length <= 1) {
      return found;
    }
    let candidates = found;
    if (!refTarget.database && this.projectConfig.defaultDatabase) {
      const inDefaultDatabase = candidates.filter(
        (action) => action.getTarget().database === this.projectConfig.defaultDatabase,
      );
      if (inDefaultDatabase.length > 0) {
        candidates = inDefaultDatabase;
      }
    }
    if (!refTarget.schema && this.projectConfig.defaultSchema) {
      const inDefaultSchema = candidates.filter(
        (action) => action.getTarget().schema === this.projectConfig.defaultSchema,
      );
      if (inDefaultSchema.length > 0) {
        candidates = inDefaultSchema;
      }
    }
    return candidates.length === 1 ? candidates : found;
  }

  public resolve(ref: Resolvable | string[], ...rest: string[]): string {
    ref = toResolvable(ref, rest);
    const allResolved = this.findActions(utils.resolvableAsTarget(ref));
    if (allResolved.length > 1) {
      this.compileError(new Error(utils.ambiguousActionNameMsg(ref, allResolved)));
      return "";
    }
    const resolved = allResolved.length > 0 ? allResolved[0] : undefined;

    if (resolved && resolved instanceof Operation && !resolved.getHasOutput()) {
      this.compileError(
        new Error("Actions cannot resolve operations which do not produce output."),
      );
      return "";
    }

    if (resolved) {
      if (resolved instanceof Declaration) {
        return this.compilationSql().resolveTarget(resolved.getTarget());
      }
      return this.compilationSql().resolveTarget(this.finalizeTarget(resolved.getTarget()));
    }

    this.compileError(new Error(`Could not resolve ${JSON.stringify(ref)}`));
    return "";
  }

  /**
   * Defines a SQL operation.
   *
   * Available only in the `/definitions` directory.
   *
   * @see [operation](Operation) for examples on how to use.
   */
  public operate(
    name: string,
    queryOrConfig?:
      Contextable<IActionContext, string | string[]> | sqlanvil.ActionConfig.OperationConfig,
  ): Operation {
    const filename = utils.getCallerFile(this.rootDir);
    let operation: Operation;
    if (!!queryOrConfig && typeof queryOrConfig === "object") {
      operation = new Operation(this, {
        name,
        ...(!(queryOrConfig as any).fileName ? { filename } : {}),
        ...queryOrConfig,
      });
    } else {
      operation = new Operation(this, { name, filename });
      if (queryOrConfig) {
        operation.queries(queryOrConfig as AContextable<string>);
      }
    }
    this.actions.push(operation);
    return operation;
  }

  public rlsPolicy(config: IRlsPolicyConfig): RlsPolicy {
    const filename = utils.getCallerFile(this.rootDir);
    const rlsPolicy = new RlsPolicy(this, { filename, ...config });
    this.actions.push(rlsPolicy);
    return rlsPolicy;
  }

  public realtimePublication(config: IRealtimePublicationConfig): RealtimePublication {
    const filename = utils.getCallerFile(this.rootDir);
    const realtimePublication = new RealtimePublication(this, { filename, ...config });
    this.actions.push(realtimePublication);
    return realtimePublication;
  }

  public wrapper(config: IWrapperConfig): Wrapper {
    const filename = utils.getCallerFile(this.rootDir);
    const wrapper = new Wrapper(this, { filename, ...config });
    this.actions.push(wrapper);
    (config.foreignTables || []).forEach((ft) => {
      const foreignTable = new ForeignTable(this, {
        filename,
        name: ft.name,
        schema: ft.schema,
        server: config.server,
        options: ft.options,
        columns: ft.columns,
        dependsOn: config.name,
      });
      this.actions.push(foreignTable);
    });
    return wrapper;
  }

  public vectorIndex(config: IVectorIndexConfig): VectorIndex {
    const filename = utils.getCallerFile(this.rootDir);
    const vectorIndex = new VectorIndex(this, { filename, ...config });
    this.actions.push(vectorIndex);
    return vectorIndex;
  }

  /**
   * Creates a table, view, or incremental table.
   *
   * Available only in the `/definitions` directory.
   *
   * @see [Operation](Operation) for examples on how to make tables.
   * @see [View](View) for examples on how to make views.
   * @see [IncrementalTable](IncrementalTable) for examples on how to make incremental tables.
   */
  public publish(
    name: string,
    queryOrConfig?:
      | Contextable<ITableContext, string>
      | sqlanvil.ActionConfig.TableConfig
      | sqlanvil.ActionConfig.ViewConfig
      | sqlanvil.ActionConfig.IncrementalTableConfig
      | ILegacyTableConfig
      // `any` is used here to facilitate the type merging of legacy table configs, which are very
      // different to the new structures.
      | any,
  ): Table | IncrementalTable | View {
    // In v4, consider replacing publish with separate methods for each action type.
    const filename = utils.getCallerFile(this.rootDir);
    let newTable: Table | IncrementalTable | View = new View(this, {
      type: "view",
      name,
      filename,
    });
    if (!!queryOrConfig) {
      if (typeof queryOrConfig === "object") {
        const defaultFilename = !queryOrConfig.fileName ? { filename } : {};
        if (queryOrConfig?.type === "view" || queryOrConfig.type === undefined) {
          newTable = new View(this, { type: "view", name, ...defaultFilename, ...queryOrConfig });
        } else if (queryOrConfig?.type === "incremental") {
          newTable = new IncrementalTable(this, {
            type: "incremental",
            name,
            ...defaultFilename,
            ...queryOrConfig,
          });
        } else if (queryOrConfig?.type === "table") {
          newTable = new Table(this, {
            type: "table",
            name,
            ...defaultFilename,
            ...queryOrConfig,
          });
        } else {
          throw Error(`Unrecognized table type: ${queryOrConfig.type}`);
        }
      } else {
        // The queryOrConfig is not an object, so it must be a string query.
        newTable.query(queryOrConfig);
      }
    }
    this.actions.push(newTable);
    return newTable;
  }

  /**
   * Adds a sqlanvil assertion the compiled graph.
   *
   * Available only in the `/definitions` directory.
   *
   * @see [assertion](Assertion) for examples on how to use.
   */
  public assert(
    name: string,
    queryOrConfig?: AContextable<string> | sqlanvil.ActionConfig.AssertionConfig,
    // // `any` is used here to facilitate the type merging of legacy declaration configs options,
    // // without breaking typescript consumers of sqlanvil.
    // | any
  ): Assertion {
    const filename = utils.getCallerFile(this.rootDir);
    let assertion: Assertion;
    if (!!queryOrConfig && typeof queryOrConfig === "object") {
      assertion = new Assertion(this, {
        name,
        ...(!(queryOrConfig as any).fileName ? { filename } : {}),
        ...queryOrConfig,
      });
    } else {
      assertion = new Assertion(this, { name, filename });
      if (queryOrConfig) {
        assertion.query(queryOrConfig as AContextable<string>);
      }
    }
    this.actions.push(assertion);
    return assertion;
  }

  /**
   * Declares the dataset as a sqlanvil data source.
   *
   * Available only in the `/definitions` directory.
   *
   * @see [Declaration](Declaration) for examples on how to use.
   */
  public declare(
    config:
      | sqlanvil.ActionConfig.DeclarationConfig
      // `any` is used here to facilitate the type merging of legacy declaration configs options,
      // without breaking typescript consumers of sqlanvil.
      | any,
  ): Declaration {
    const filename = config.filename || utils.getCallerFile(this.rootDir);
    const connectionName = config.connection;
    const warehouseConnection = this.projectConfig.warehouseConnection;
    // Shallow-clone before handing the config to Declaration: verifyConfig renames
    // `database`/`schema` -> `project`/`dataset` and replaces `columns` with protos IN PLACE, so
    // passing the caller's object through would mutate a shared sources list (upstream #2280 /
    // #2283). publish(), operate() and assert() already spread theirs. The connection paths below
    // keep reading the caller's untouched `config`.
    const declarationConfig = !!config && typeof config === "object" ? { ...config } : config;

    // No connection, or it points at the warehouse itself => plain declaration.
    if (!connectionName || connectionName === warehouseConnection) {
      const declaration = new Declaration(this, declarationConfig, filename);
      this.actions.push(declaration);
      return declaration;
    }

    const connections = this.projectConfig.connections || {};
    const connection = connections[connectionName];
    const declaration = new Declaration(this, declarationConfig, filename);
    if (!connection) {
      this.compileError(
        new Error(`Unknown connection "${connectionName}" on declaration "${config.name}".`),
        filename,
        declaration.getTarget(),
      );
      this.actions.push(declaration);
      return declaration;
    }
    // Empty columnTypes is allowed at COMPILE (the graph stays structurally valid — important
    // for migrations, where hundreds of declarations get introspected incrementally); the
    // extract fails at RUN time with the introspect command to fix it.

    if (
      this.projectConfig.warehouse !== "postgres" &&
      this.projectConfig.warehouse !== "supabase"
    ) {
      this.compileError(
        new Error(
          `Reading connection "${connectionName}" from a ${this.projectConfig.warehouse} ` +
            "warehouse is not yet supported.",
        ),
        filename,
        declaration.getTarget(),
      );
      this.actions.push(declaration);
      return declaration;
    }

    const serverName = `${connectionName}_srv`;
    const extSchema = `${connectionName}_ext`;

    // MySQL/MariaDB sources have no Postgres FDW — runner-extract is their default and only mode.
    // Reject an explicit `mode: "fdw"` with a clear error instead of emitting a broken
    // postgres_fdw server against a MySQL host.
    const mode = connection.mode || (connection.platform === "mysql" ? "runner-extract" : "fdw");
    if (connection.platform === "mysql" && mode !== "runner-extract") {
      this.compileError(
        new Error(
          `Connection "${connectionName}": MySQL/MariaDB sources support only ` +
            `mode "runner-extract" (there is no Postgres FDW for MySQL); got "${mode}".`,
        ),
        filename,
        declaration.getTarget(),
      );
      this.actions.push(declaration);
      return declaration;
    }

    // Runner-extract mode: materialize the source into a plain table at run time (keyless — no FDW
    // server, no Vault secret, no wrappers/postgis on the branch) instead of a live foreign table.
    // The Extract action is the ref-able stand-in; the CLI reads the source and loads the rows during
    // `run`. (BigQuery and MySQL; other platforms fall through to the FDW path.)
    if (
      mode === "runner-extract" &&
      (connection.platform === "bigquery" || connection.platform === "mysql")
    ) {
      // An explicit `schema:` on the declaration names the SOURCE namespace (BigQuery dataset /
      // MySQL database), overriding the connection default — so ONE connection per source
      // project/host serves declarations across many datasets. The materialized table then
      // keeps that name as its Postgres schema (`ods.zip_code` stays `ods.zip_code`), which
      // also keeps Dataform-style schema-qualified refs resolving after a migration.
      // Undeclared schema = the pre-1.22 behavior: connection.dataset + the `<conn>_ext`
      // schema. Accept both the legacy `schema` and the modern `dataset` spelling.
      const declaredSchema = config.schema || config.dataset;
      this.actions.push(
        new Extract(this, {
          filename,
          name: config.name,
          schema: declaredSchema || extSchema,
          connectionName,
          platform: connection.platform,
          project: connection.project,
          dataset:
            connection.platform === "bigquery"
              ? declaredSchema || connection.dataset
              : connection.dataset,
          database:
            connection.platform === "mysql" ? declaredSchema || connection.database : undefined,
          sourceName: config.name,
          billingProject: connection.billingProject,
          columnTypes: config.columnTypes,
        }),
      );
      // The Extract (above) is the ref-able stand-in; the plain `declaration` built earlier is
      // intentionally NOT pushed, mirroring the FDW path.
      return declaration;
    }

    // FDW mode from here on: the live foreign table can't exist without its column list, so
    // (unlike runner-extract, which defers to run time) empty columnTypes is a compile error.
    const columnTypes = config.columnTypes || {};
    if (Object.keys(columnTypes).length === 0) {
      this.compileError(
        new Error(
          `Declaration "${config.name}" on FDW connection "${connectionName}" requires ` +
            "`columnTypes`; run `sqlanvil introspect " +
            `${connectionName} ${config.schema || config.dataset || ""}.${config.name}\`.`,
        ),
        filename,
        declaration.getTarget(),
      );
      this.actions.push(declaration);
      return declaration;
    }

    if (!this.foreignServers.has(connectionName)) {
      this.foreignServers.add(connectionName);
      if (connection.platform === "bigquery") {
        this.actions.push(
          new Wrapper(this, {
            filename,
            name: serverName,
            provider: "bigquery",
            server: serverName,
            serverOptions: {
              // Bill query jobs to `billingProject` when set (e.g. read bigquery-public-data
              // but bill your own project); otherwise the source project bills itself.
              project_id: connection.billingProject || connection.project,
              dataset_id: connection.dataset,
            },
            credential: { saKeyId: connection.saKeyId },
          }),
        );
      } else {
        this.actions.push(
          new Wrapper(this, {
            filename,
            name: serverName,
            provider: "postgres_fdw",
            server: serverName,
            serverOptions: {
              host: connection.host,
              port: String(connection.port || 5432),
              dbname: connection.database,
            },
            // Emit a CREATE USER MAPPING; user/password are injected at run time
            // from .df-credentials.json's `connections` map (see run-time substitution).
            userMappingConnection: connectionName,
          }),
        );
      }
    }

    // BigQuery: with a separate `billingProject`, the server's project_id is the billing project,
    // so the plain `table` option would resolve `billingProject.dataset.table` (wrong project).
    // Read the source via a full-FQN subquery instead — bills `billingProject`, reads `project`.
    const bqTable = connection.billingProject
      ? `(select ${Object.keys(columnTypes).join(", ")} from ` +
        `\`${connection.project}.${connection.dataset}.${config.name}\`)`
      : config.name;
    const ftOptions =
      connection.platform === "bigquery"
        ? { table: bqTable }
        : {
            // Accept both the legacy `schema` and the modern `dataset` spelling, else an
            // explicit source schema silently falls back to the connection default.
            schema_name: config.schema || config.dataset || connection.defaultSchema || "public",
            table_name: config.name,
          };

    this.actions.push(
      new ForeignTable(this, {
        filename,
        name: config.name,
        schema: extSchema,
        server: serverName,
        options: ftOptions,
        columns: config.columnTypes,
        dependsOn: serverName,
      }),
    );
    // The ForeignTable (above) is the ref-able stand-in for this source; the
    // `declaration` constructed earlier is intentionally NOT pushed in the bridge path.
    return declaration;
  }

  /**
   * Creates a Test action.
   *
   * Available only in the `/definitions` directory.
   *
   * @see [Test](Test) for examples on how to use.
   *
   * <!-- This doesn't currently support passing of config blocks as the second argument, but it
   * could in the future. -->
   * <!-- Note: this action type isn't very thoroughly tested, so careful with changes -->
   */
  public test(name: string): Test {
    const newTest = new Test(this, { name });
    newTest.session = this;
    newTest.setFilename(utils.getCallerFile(this.rootDir));
    // Add it to global index.
    this.tests.push(newTest);
    return newTest;
  }

  /**
   * Creates a Notebook action.
   *
   * Available only in the `/definitions` directory.
   *
   * @see [Notebook](Notebook) for examples on how to use.
   */
  public notebook(config: sqlanvil.ActionConfig.NotebookConfig): Notebook {
    const configFileName = utils.getCallerFile(this.rootDir);
    const notebook = new Notebook(this, config, configFileName);
    this.actions.push(notebook);
    return notebook;
  }

  public jitData(key: string, data: unknown): void {
    // Rejected for the same reason as .jitCode() — jitData() only ever feeds the JiT
    // compilation context, and sqlanvil has no JiT runtime to consume it. See
    // rejectJitCompilation in core/utils.ts and the 3.0.64 note in version.bzl.
    utils.rejectJitCompilation("jitData()");

    if (this.jitContextData.fields[key] !== undefined) {
      throw new Error(`JiT context data with key ${key} already exists.`);
    }

    this.jitContextData.fields[key] = unknownToValue(data);
  }
  public compileError(err: Error | string, path?: string, actionTarget?: sqlanvil.ITarget) {
    const fileName =
      path || this.currentActionFile || utils.getCallerFile(this.rootDir) || __filename;

    const compileError = sqlanvil.CompilationError.create({
      fileName,
      actionName: !!actionTarget ? targetAsReadableString(actionTarget) : undefined,
      actionTarget,
    });
    if (typeof err === "string") {
      compileError.message = err;
    } else {
      compileError.message = err.message;
      compileError.stack = err.stack;
    }
    this.graphErrors.compilationErrors.push(compileError);
  }

  public compile(): sqlanvil.CompiledGraph {
    this.actions.push(...this.tests);
    this.indexedActions = new ResolvableMap(
      this.actions.map((action) => ({ actionTarget: action.getTarget(), value: action })),
    );

    // defaultLocation is no longer a required parameter to support location auto-selection.
    if (
      !!this.projectConfig.vars &&
      !Object.values(this.projectConfig.vars).every((value) => typeof value === "string")
    ) {
      throw new Error("Custom variables defined in workflow settings can only be strings.");
    }

    const compiledGraph = sqlanvil.CompiledGraph.create({
      projectConfig: this.projectConfig,
      tables: this.compileGraphChunk(
        this.actions.filter(
          (action) =>
            action instanceof Table || action instanceof View || action instanceof IncrementalTable,
        ),
      ),
      operations: this.compileGraphChunk(
        this.actions.filter(
          (action) =>
            action instanceof Operation ||
            action instanceof RlsPolicy ||
            action instanceof RealtimePublication ||
            action instanceof Wrapper ||
            action instanceof ForeignTable ||
            action instanceof VectorIndex,
        ),
      ),
      assertions: this.compileGraphChunk(
        this.actions.filter((action) => action instanceof Assertion),
      ),
      declarations: this.compileGraphChunk(
        this.actions.filter((action) => action instanceof Declaration),
      ),
      tests: this.compileGraphChunk(this.actions.filter((action) => action instanceof Test)),
      notebooks: this.compileGraphChunk(
        this.actions.filter((action) => action instanceof Notebook),
      ),
      dataPreparations: this.compileGraphChunk(
        this.actions.filter((action) => action instanceof DataPreparation),
      ),
      exports: this.compileGraphChunk(this.actions.filter((action) => action instanceof Export)),
      imports: this.compileGraphChunk(this.actions.filter((action) => action instanceof Import)),
      extracts: this.compileGraphChunk(this.actions.filter((action) => action instanceof Extract)),
      scripts: this.compileGraphChunk(this.actions.filter((action) => action instanceof Script)),
      graphErrors: this.graphErrors,
      sqlanvilCoreVersion,
      jitData: this.jitContextData,
    });

    if (this.projectConfig.includeTestsInCompiledGraph) {
      this.addTestsToCompiledGraph(this.actions);
    }

    // Upstream #2461 / #2476. Not checked: notebooks (they cannot set a dataset in their config),
    // operations without `hasOutput: true` (they materialize nothing in a dataset), and exports,
    // extracts and scripts (an export writes a file, an extract always names its own
    // `<connection>_ext` schema, and a script runs a program). Imports load a table, so they are.
    this.checkActionTargetsHaveDataset(
      [].concat(
        compiledGraph.tables,
        compiledGraph.assertions,
        compiledGraph.operations.filter((operation) => operation.hasOutput),
        compiledGraph.dataPreparations,
        compiledGraph.imports,
      ),
    );

    this.fullyQualifyDependencies(
      [].concat(
        compiledGraph.tables,
        compiledGraph.assertions,
        compiledGraph.operations,
        compiledGraph.notebooks,
        compiledGraph.dataPreparations,
        compiledGraph.exports,
        compiledGraph.imports,
        compiledGraph.extracts,
        compiledGraph.scripts,
        compiledGraph.tests,
      ),
    );

    this.removeUnreferencedExtracts(compiledGraph);

    this.alterActionName(
      [].concat(
        compiledGraph.tables,
        compiledGraph.assertions,
        compiledGraph.operations,
        compiledGraph.notebooks,
        compiledGraph.dataPreparations,
        compiledGraph.exports,
        compiledGraph.imports,
        compiledGraph.extracts,
        compiledGraph.scripts,
        compiledGraph.tests,
      ),
      [].concat(compiledGraph.declarations.map((declaration) => declaration.target)),
    );

    this.removeNonUniqueActionsFromCompiledGraph(compiledGraph);

    // Built from the compiled actions, after alterActionName, so that each entry carries the
    // schema suffix and table prefix exactly as the action's own target does (upstream #2506).
    // Before, `targets` held the unsuffixed targets, so it didn't match the actions it lists.
    compiledGraph.targets = []
      .concat(
        compiledGraph.tables,
        compiledGraph.assertions,
        compiledGraph.operations,
        compiledGraph.declarations,
        compiledGraph.notebooks,
        compiledGraph.dataPreparations,
        compiledGraph.exports,
        compiledGraph.imports,
        compiledGraph.extracts,
        compiledGraph.scripts,
        compiledGraph.tests,
      )
      .map((action) => action.target);

    this.checkTestNameUniqueness(compiledGraph.tests);

    this.checkCircularity(
      [].concat(
        compiledGraph.tables,
        compiledGraph.assertions,
        compiledGraph.operations,
        compiledGraph.notebooks,
        compiledGraph.dataPreparations,
        compiledGraph.exports,
        compiledGraph.imports,
        compiledGraph.extracts,
        compiledGraph.scripts,
        compiledGraph.tests,
      ),
    );
    verifyObjectMatchesProto(
      sqlanvil.CompiledGraph,
      compiledGraph,
      VerifyProtoErrorBehaviour.SUGGEST_REPORTING_TO_DATAFORM_TEAM,
    );
    return compiledGraph;
  }

  public compileToBase64() {
    return encode64(sqlanvil.CompiledGraph, this.compile());
  }

  public finalizeDatabase(database: string): string {
    return `${database}${this.getDatabaseSuffixWithUnderscore()}`;
  }

  public finalizeSchema(schema: string): string {
    return `${schema}${this.getSchemaSuffixWithUnderscore()}`;
  }

  public finalizeName(name: string): string {
    return `${this.getTablePrefixWithUnderscore()}${name}`;
  }

  public finalizeTarget(target: sqlanvil.ITarget): sqlanvil.Target {
    return sqlanvil.Target.create({
      ...target,
      database: target.database ? this.finalizeDatabase(target.database) : undefined,
      schema: target.schema ? this.finalizeSchema(target.schema) : undefined,
      name: target.name ? this.finalizeName(target.name) : undefined,
    });
  }

  private getDatabaseSuffixWithUnderscore() {
    return !!this.projectConfig.databaseSuffix ? `_${this.projectConfig.databaseSuffix}` : "";
  }

  private getSchemaSuffixWithUnderscore() {
    return !!this.projectConfig.schemaSuffix ? `_${this.projectConfig.schemaSuffix}` : "";
  }

  private getTablePrefixWithUnderscore() {
    return !!this.projectConfig.tablePrefix ? `${this.projectConfig.tablePrefix}_` : "";
  }

  private compileGraphChunk<T>(actions: Action[]): T[] {
    const compiledChunks: T[] = [];

    actions.forEach((action) => {
      // Track the action's file so that compileError() called synchronously
      // from within the action's callback (e.g. Session.resolve) can attribute
      // the error without depending on getCallerFile.
      this.currentActionFile = action.getFileName() || undefined;
      try {
        const compiledChunk = action.compile();
        compiledChunks.push(compiledChunk as any);
      } catch (e) {
        this.compileError(e, this.currentActionFile, action.getTarget());
      } finally {
        this.currentActionFile = undefined;
      }
    });

    return compiledChunks;
  }

  // Dataform-parity declaration semantics: a declaration nothing references is inert. In
  // runner-extract mode each declaration compiles to an Extract action, which a full run
  // would materialize — so an unreferenced declaration (whose source table may deliberately
  // not exist yet) would fail runs and copy tables nobody reads. Prune extracts with no
  // dependents; adding a ref() later simply brings the extract back on the next compile.
  // A referenced declaration whose source is missing still fails at RUN time — exactly like
  // a hand-written `select * from bad_project.bad_table`.
  private removeUnreferencedExtracts(compiledGraph: sqlanvil.ICompiledGraph) {
    if (!compiledGraph.extracts?.length) {
      return;
    }
    const referenced = new Set<string>();
    []
      .concat(
        compiledGraph.tables,
        compiledGraph.assertions,
        compiledGraph.operations,
        compiledGraph.notebooks,
        compiledGraph.dataPreparations,
        compiledGraph.exports,
        compiledGraph.imports,
        compiledGraph.scripts,
        compiledGraph.tests,
      )
      .forEach((action: { dependencyTargets?: sqlanvil.ITarget[] }) =>
        (action.dependencyTargets || []).forEach((dependency) =>
          referenced.add(targetStringifier.stringify(dependency)),
        ),
      );
    const prunedTargets = new Set(
      compiledGraph.extracts
        .filter((extract) => !referenced.has(targetStringifier.stringify(extract.target)))
        .map((extract) => targetStringifier.stringify(extract.target)),
    );
    if (prunedTargets.size === 0) {
      return;
    }
    compiledGraph.extracts = compiledGraph.extracts.filter(
      (extract) => !prunedTargets.has(targetStringifier.stringify(extract.target)),
    );
    compiledGraph.targets = compiledGraph.targets.filter(
      (target) => !prunedTargets.has(targetStringifier.stringify(target)),
    );
  }

  private checkActionTargetsHaveDataset(actions: ActionProto[]) {
    actions.forEach((action) => {
      // Data preparations can have multiple outputs, all of which are listed in `targets`.
      const dataPreparationTargets = (action as sqlanvil.IDataPreparation).targets;
      const targets = dataPreparationTargets?.length ? dataPreparationTargets : [action.target];
      targets.forEach((target) => {
        if (!target?.schema) {
          this.compileError(
            new Error(
              "Action targets must have a dataset (schema). Set defaultDataset in " +
                "workflow_settings.yaml or dataset in the action config.",
            ),
            action.fileName,
            target,
          );
        }
      });
    });
  }

  private fullyQualifyDependencies(actions: ActionProto[]) {
    actions.forEach((action) => {
      const fullyQualifiedDependencies: { [name: string]: sqlanvil.ITarget } = {};
      if (action instanceof sqlanvil.Declaration || !action.dependencyTargets) {
        // Declarations cannot have dependencies.
        return;
      }
      for (const dependency of action.dependencyTargets) {
        const possibleDeps = this.findActions(dependency);
        if (possibleDeps.length === 0) {
          // We couldn't find a matching target.
          this.compileError(
            new Error(
              `Missing dependency detected: Action "${targetAsReadableString(
                action.target,
              )}" depends on "${utils.stringifyResolvable(dependency)}" which does not exist`,
            ),
            action.fileName,
            action.target,
          );
        } else if (possibleDeps.length === 1) {
          // We found a single matching target, and fully-qualify it if it's a normal dependency.
          const dependencyTarget = possibleDeps[0].getTarget();
          fullyQualifiedDependencies[targetAsReadableString(dependencyTarget)] = dependencyTarget;

          if (dependency.includeDependentAssertions) {
            this.actionAssertionMap
              .find(dependency)
              .forEach(
                (assertion) =>
                  (fullyQualifiedDependencies[targetAsReadableString(assertion.getTarget())] =
                    assertion.getTarget()),
              );
          }
        } else {
          // Too many targets matched the dependency.
          this.compileError(
            new Error(utils.ambiguousActionNameMsg(dependency, possibleDeps)),
            action.fileName,
            action.target,
          );
        }
      }
      action.dependencyTargets = Object.values(fullyQualifiedDependencies);
    });
  }

  private alterActionName(actions: ActionProto[], declarationTargets: sqlanvil.ITarget[]) {
    const { tablePrefix, schemaSuffix, databaseSuffix } = this.projectConfig;

    if (!tablePrefix && !schemaSuffix && !databaseSuffix) {
      return;
    }

    const newTargetByOriginalTarget = new Map<string, sqlanvil.ITarget>();
    declarationTargets.forEach((declarationTarget) =>
      newTargetByOriginalTarget.set(
        targetStringifier.stringify(declarationTarget),
        declarationTarget,
      ),
    );

    actions.forEach((action) => {
      newTargetByOriginalTarget.set(
        targetStringifier.stringify(action.target),
        this.finalizeTarget(action.target),
      );
      action.target = newTargetByOriginalTarget.get(targetStringifier.stringify(action.target));
    });

    // Fix up dependencies in case those dependencies' names have changed.
    const getUpdatedTarget = (originalTarget: sqlanvil.ITarget) => {
      // It's possible that we don't have a new Target for a dependency that failed to compile,
      // so fall back to the original Target.
      if (!newTargetByOriginalTarget.has(targetStringifier.stringify(originalTarget))) {
        return originalTarget;
      }
      return newTargetByOriginalTarget.get(targetStringifier.stringify(originalTarget));
    };
    actions.forEach((action) => {
      if (!(action instanceof sqlanvil.Declaration)) {
        // Declarations cannot have dependencies.
        action.dependencyTargets = (action.dependencyTargets || []).map(getUpdatedTarget);
      }

      if (action instanceof sqlanvil.Assertion && !!action.parentAction) {
        action.parentAction = getUpdatedTarget(action.parentAction);
      }
    });
  }

  private checkTestNameUniqueness(tests: sqlanvil.ITest[]) {
    const allNames: string[] = [];
    tests.forEach((testProto) => {
      if (allNames.includes(testProto.name)) {
        this.compileError(
          new Error(`Duplicate test name detected: "${testProto.name}"`),
          testProto.fileName,
        );
      }
      allNames.push(testProto.name);
    });
  }

  private checkCircularity(actions: ActionProto[]) {
    const allActionsByStringifiedTarget = new Map<string, ActionProto>(
      actions.map((action) => [targetStringifier.stringify(action.target), action]),
    );

    // Type exports for tarjan-graph are unfortunately wrong, so we have to do this minor hack.
    const tarjanGraph: TarjanGraph = new (TarjanGraphConstructor as any)();
    actions.forEach((action) => {
      // Declarations cannot have dependencies.
      const cleanedDependencies = (
        action instanceof sqlanvil.Declaration || !action.dependencyTargets
          ? []
          : action.dependencyTargets
      ).filter(
        (dependency) =>
          !!allActionsByStringifiedTarget.get(targetStringifier.stringify(dependency)),
      );
      tarjanGraph.add(
        targetStringifier.stringify(action.target),
        cleanedDependencies.map((target) => targetStringifier.stringify(target)),
      );
    });
    const cycles = tarjanGraph.getCycles();
    cycles.forEach((cycle) => {
      const firstActionInCycle = allActionsByStringifiedTarget.get(cycle[0].name);
      const message = `Circular dependency detected in chain: [${cycle
        .map((vertex) => vertex.name)
        .join(" > ")} > ${targetAsReadableString(firstActionInCycle.target)}]`;
      this.compileError(new Error(message), firstActionInCycle.fileName, firstActionInCycle.target);
    });
  }

  private addTestsToCompiledGraph(actions: Action[]) {
    actions
      .filter((action) => action instanceof Test)
      .map((test) => test as Test)
      .forEach((currentTest) => {
        const testTargets = this.indexedActions.find(currentTest.getTestTarget());
        testTargets.forEach((action) => {
          if (!(action instanceof Table || action instanceof View)) {
            this.compileError(
              new Error(
                `Tests are only supported for Tables and Views. Action "${targetAsReadableString(action.getTarget())}" is not a table or view".`,
              ),
              action.getFileName(),
              action.getTarget(),
            );
          }
        });
        testTargets
          .map((action) => action as Table | View)
          .forEach((tableOrViewAction) =>
            tableOrViewAction.dependencies(utils.resolvableAsTarget(currentTest.getTarget())),
          );
      });
  }

  private removeNonUniqueActionsFromCompiledGraph(compiledGraph: sqlanvil.CompiledGraph) {
    function getNonUniqueTargets(targets: sqlanvil.ITarget[]): Set<string> {
      const allTargets = new Set<string>();
      const nonUniqueTargets = new Set<string>();

      targets.forEach((target) => {
        if (allTargets.has(targetStringifier.stringify(target))) {
          nonUniqueTargets.add(targetStringifier.stringify(target));
        }
        allTargets.add(targetStringifier.stringify(target));
      });

      return nonUniqueTargets;
    }

    const actions = [].concat(
      compiledGraph.tables,
      compiledGraph.assertions,
      compiledGraph.operations,
      compiledGraph.declarations,
      compiledGraph.notebooks,
      compiledGraph.dataPreparations,
      compiledGraph.scripts,
    );

    const nonUniqueActionsTargets = getNonUniqueTargets(actions.map((action) => action.target));
    const nonUniqueActionsCanonicalTargets = getNonUniqueTargets(
      actions.map((action) => action.canonicalTarget),
    );

    const isUniqueAction = (action: ActionProto) => {
      const isNonUniqueTarget = nonUniqueActionsTargets.has(
        targetStringifier.stringify(action.target),
      );
      const isNonUniqueCanonicalTarget = nonUniqueActionsCanonicalTargets.has(
        targetStringifier.stringify(action.canonicalTarget),
      );

      if (isNonUniqueTarget) {
        this.compileError(
          new Error(
            `Duplicate action name detected. Names within a schema must be unique across tables, declarations, assertions, and operations:\n"${JSON.stringify(
              action.target,
            )}"`,
          ),
          action.fileName,
          action.target,
        );
      }
      if (isNonUniqueCanonicalTarget) {
        this.compileError(
          new Error(
            `Duplicate canonical target detected. Canonical targets must be unique across tables, declarations, assertions, and operations:\n"${JSON.stringify(
              action.canonicalTarget,
            )}"`,
          ),
          action.fileName,
          action.target,
        );
      }

      return !isNonUniqueTarget && !isNonUniqueCanonicalTarget;
    };

    compiledGraph.tables = compiledGraph.tables.filter(isUniqueAction);
    compiledGraph.operations = compiledGraph.operations.filter(isUniqueAction);
    compiledGraph.declarations = compiledGraph.declarations.filter(isUniqueAction);
    compiledGraph.assertions = compiledGraph.assertions.filter(isUniqueAction);
    compiledGraph.notebooks = compiledGraph.notebooks.filter(isUniqueAction);
    compiledGraph.dataPreparations = compiledGraph.dataPreparations.filter(isUniqueAction);
    compiledGraph.scripts = compiledGraph.scripts.filter(isUniqueAction);
  }
}

function definesDataset(type: string) {
  return type === "view" || type === "table" || type === "incremental";
}

function getCanonicalProjectConfig(originalProjectConfig: sqlanvil.ProjectConfig) {
  return sqlanvil.ProjectConfig.create({
    warehouse: originalProjectConfig.warehouse,
    defaultSchema: originalProjectConfig.defaultSchema,
    defaultDatabase: originalProjectConfig.defaultDatabase,
    assertionSchema: originalProjectConfig.assertionSchema,
  });
}
