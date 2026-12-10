import { verifyObjectMatchesProto, VerifyProtoErrorBehaviour } from "sa/common/protos";
import { ActionBuilder } from "sa/core/actions";
import { Resolvable } from "sa/core/contextables";
import * as Path from "sa/core/path";
import { Session } from "sa/core/session";
import {
  actionConfigToCompiledGraphTarget,
  checkAssertionsForDependency,
  configTargetToCompiledGraphTarget,
  requireActionsConfigFile,
  resolveActionsConfigFilename,
} from "sa/core/utils";
import { sqlanvil } from "sa/protos/ts";

/**
 * Notebooks run Jupyter Notebook files, and can output content to the storage buckets defined in
 * `workflow_settings.yaml` files.
 *
 * You can create notebooks in the following ways. Available config options are defined in
 * [NotebookConfig](configs#sqlanvil-ActionConfig-NotebookConfig), and are shared across all the
 * following ways of creating notebooks.
 *
 * **Using action configs files:**
 *
 * ```yaml
 * # definitions/actions.yaml
 * actions:
 * - notebook:
 *     filename: name.ipynb
 * ```
 *
 * ```ipynb
 * # definitions/name.ipynb
 * { "cells": [] }
 * ```
 *
 * **Using the Javascript API:**
 *
 * ```js
 * // definitions/file.js
 * notebook({ name: "name", filename: "name.ipynb" })
 * ```
 *
 * ```ipynb
 * # definitions/name.ipynb
 * { "cells": [] }
 * ```
 *
 * **Naming the notebook:**
 *
 * By default a notebook action is named after its notebook file, without the extension:
 * `filename: name.ipynb` creates a notebook called `name`. Set `name` in the config to override
 * that. Other actions then refer to it by the new name, for example in `dependencies`. Because the
 * name no longer comes from the file, one notebook file can back several notebook actions:
 *
 * ```yaml
 * # definitions/actions.yaml
 * actions:
 * - notebook:
 *     filename: report.ipynb
 *     name: daily_report
 * ```
 *
 * In the Javascript API the name is the first argument.
 */
export class Notebook extends ActionBuilder<sqlanvil.Notebook> {
  /** @hidden Hold a reference to the Session instance. */
  public session: Session;
  /**
   * @hidden If true, adds the inline assertions of dependencies as direct dependencies for this
   * action.
   */
  public dependOnDependencyAssertions: boolean = false;

  /**
   * @hidden Stores the generated proto for the compiled graph.
   */
  private proto = sqlanvil.Notebook.create();

  /** @hidden */
  constructor(session?: Session, unverifiedConfig?: any, configPath?: string) {
    super(session);

    const config = this.verifyConfig(unverifiedConfig);

    if (!config.name) {
      config.name = Path.basename(config.filename);
    }
    const target = actionConfigToCompiledGraphTarget(config);
    config.filename = resolveActionsConfigFilename(config.filename, configPath);

    this.session = session;
    this.proto.target = this.applySessionToTarget(target, session.projectConfig, config.filename, {
      validateTarget: true,
    });
    this.proto.canonicalTarget = this.applySessionToTarget(target, session.canonicalProjectConfig);
    this.proto.tags = config.tags;
    this.dependOnDependencyAssertions = config.dependOnDependencyAssertions;
    if (config.dependencyTargets) {
      this.dependencies(
        config.dependencyTargets.map((dependencyTarget) =>
          configTargetToCompiledGraphTarget(sqlanvil.ActionConfig.Target.create(dependencyTarget)),
        ),
      );
    }
    this.proto.fileName = config.filename;
    if (config.disabled) {
      this.proto.disabled = config.disabled;
    }

    const notebookContents = requireActionsConfigFile(config.filename, session, "ipynb").asJson;
    this.proto.notebookContents = JSON.stringify(
      stripNotebookOutputsAndMetadata(notebookContents, config.filename),
    );
  }

  /**
   * Sets or overrides the contents of the notebook to run. Not recommended in general; using
   * separate `.ipynb` files for notebooks is preferred.
   */
  public ipynb(contents: object): Notebook {
    this.proto.notebookContents = JSON.stringify(contents);
    return this;
  }

  /** @hidden */
  public dependencies(value: Resolvable | Resolvable[]) {
    const newDependencies = Array.isArray(value) ? value : [value];
    newDependencies.forEach((resolvable) => {
      const dependencyTarget = checkAssertionsForDependency(this, resolvable);
      if (!!dependencyTarget) {
        this.proto.dependencyTargets.push(dependencyTarget);
      }
    });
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
  public compile() {
    return verifyObjectMatchesProto(
      sqlanvil.Notebook,
      this.proto,
      VerifyProtoErrorBehaviour.SUGGEST_REPORTING_TO_DATAFORM_TEAM,
    );
  }

  /**
   * @hidden Verify config checks that the constructor provided config matches the expected proto
   * structure.
   */
  private verifyConfig(unverifiedConfig: any): sqlanvil.ActionConfig.NotebookConfig {
    return verifyObjectMatchesProto(
      sqlanvil.ActionConfig.NotebookConfig,
      unverifiedConfig,
      VerifyProtoErrorBehaviour.SHOW_DOCS_LINK,
    );
  }
}

/** @hidden Removes all notebook cell outputs and metadata. */
function stripNotebookOutputsAndMetadata(
  notebookAsJson: { [key: string]: unknown },
  path: string,
): { [key: string]: unknown } {
  if (!("cells" in notebookAsJson)) {
    throw new Error(`Notebook at ${path} is invalid: cells field not present`);
  }
  if ("metadata" in notebookAsJson) {
    notebookAsJson.metadata = {};
  }
  (notebookAsJson.cells as Array<{ [key: string]: unknown }>).forEach((cell) => {
    if ("outputs" in cell) {
      cell.outputs = [];
    }
    if ("execution_count" in cell) {
      cell.execution_count = null;
    }
    if ("metadata" in cell) {
      cell.metadata = {};
    }
  });

  return notebookAsJson;
}
