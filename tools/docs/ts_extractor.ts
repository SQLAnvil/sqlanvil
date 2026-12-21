import * as ts from "@typescript/typescript6";

// Reads the doc comments of a TypeScript class with the TypeScript compiler API, for the JS-API
// reference pages (upstream #2534).

export interface IParameterDoc {
  name: string;
  optional: boolean;
  type: string;
}

export interface IClassPropertyDoc {
  name: string;
  type: string;
  descriptionMarkdown: string;
  deprecatedMarkdown: string[];
  seeMarkdown: string[];
}

export interface IClassMethodDoc {
  name: string;
  parameters: IParameterDoc[];
  returnType: string;
  descriptionMarkdown: string;
  deprecatedMarkdown: string[];
  seeMarkdown: string[];
}

export interface IClassDoc {
  name: string;
  descriptionMarkdown: string;
  properties: IClassPropertyDoc[];
  methods: IClassMethodDoc[];
}

// Extracts the public, documented members of a TypeScript class. Members marked `@hidden` or
// `@internal`, private/protected members, constructors, and members without JSDoc are skipped. A
// documented member with no explicit type or return type gets the one the TypeScript compiler
// infers for it from the class's own file (most return `this`).
export function extractClassDoc(filePath: string, className: string): IClassDoc {
  const program = ts.createProgram([filePath], {
    noResolve: true,
    noLib: true,
    types: [],
    target: ts.ScriptTarget.Latest,
  });
  const sourceFile = program.getSourceFile(filePath);
  if (!sourceFile) {
    throw new Error(`${filePath}: can't be read.`);
  }
  // Creating the checker binds the file, which also sets the parent nodes that JSDoc lookups need.
  const checker = program.getTypeChecker();
  const inferredType = (member: ts.MethodDeclaration | ts.PropertyDeclaration): string => {
    const type = ts.isMethodDeclaration(member)
      ? checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(member))
      : checker.getTypeAtLocation(member);
    return collapseWhitespace(checker.typeToString(type, member, ts.TypeFormatFlags.NoTruncation));
  };
  let targetClass: ts.ClassDeclaration | undefined;
  sourceFile.forEachChild((node) => {
    if (ts.isClassDeclaration(node) && node.name?.text === className) {
      targetClass = node;
    }
  });
  if (!targetClass) {
    throw new Error(`${filePath}: expected class ${className}.`);
  }

  const properties: IClassPropertyDoc[] = [];
  const methods: IClassMethodDoc[] = [];

  for (const member of targetClass.members) {
    if (ts.isConstructorDeclaration(member) || isNonPublicMember(member)) {
      continue;
    }
    const jsdocComments = ts.getJSDocCommentsAndTags(member).filter(ts.isJSDoc);
    if (jsdocComments.length === 0) {
      continue;
    }
    const tags = ts.getJSDocTags(member);
    if (tags.some((tag) => tag.tagName.text === "hidden" || tag.tagName.text === "internal")) {
      continue;
    }

    const { descriptionMarkdown, deprecatedMarkdown, seeMarkdown } = extractMemberJsDoc(
      jsdocComments,
      tags,
    );

    if (ts.isPropertyDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
      const name = member.name.text;
      properties.push({
        name,
        type: member.type ? formatTypeTextNode(member.type, sourceFile) : inferredType(member),
        descriptionMarkdown,
        deprecatedMarkdown,
        seeMarkdown,
      });
    } else if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
      const name = member.name.text;
      const parameters = member.parameters.map((param): IParameterDoc => {
        const paramName = param.name.getText(sourceFile);
        return {
          name: paramName,
          optional: Boolean(param.questionToken || param.initializer),
          type: formatTypeNode(
            param,
            sourceFile,
            `${filePath}: parameter "${paramName}" of ${className}.${name}()`,
          ),
        };
      });
      methods.push({
        name,
        parameters,
        returnType: member.type
          ? formatTypeTextNode(member.type, sourceFile)
          : inferredType(member),
        descriptionMarkdown,
        deprecatedMarkdown,
        seeMarkdown,
      });
    }
  }

  properties.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  methods.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const classComments = ts.getJSDocCommentsAndTags(targetClass).filter(ts.isJSDoc);
  const classDescription = classComments
    .map((doc) => (ts.getTextOfJSDocComment(doc.comment) || "").trim())
    .filter((text) => text.length > 0)
    .join("\n\n");

  return {
    name: className,
    descriptionMarkdown: classDescription,
    properties,
    methods,
  };
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isNonPublicMember(member: ts.ClassElement): boolean {
  const modifiers = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
  return Boolean(
    modifiers?.some(
      (modifier) =>
        modifier.kind === ts.SyntaxKind.PrivateKeyword ||
        modifier.kind === ts.SyntaxKind.ProtectedKeyword,
    ),
  );
}

function extractMemberJsDoc(
  jsdocComments: readonly ts.JSDoc[],
  tags: readonly ts.JSDocTag[],
): {
  descriptionMarkdown: string;
  deprecatedMarkdown: string[];
  seeMarkdown: string[];
} {
  const descriptionMarkdown = jsdocComments
    .map((doc) => (ts.getTextOfJSDocComment(doc.comment) || "").trim())
    .filter((text) => text.length > 0)
    .join("\n\n");

  const deprecatedMarkdown: string[] = [];
  const seeMarkdown: string[] = [];
  for (const tag of tags) {
    const text = (ts.getTextOfJSDocComment(tag.comment) || "").trim();
    if (!text) {
      continue;
    }
    if (tag.tagName.text === "deprecated") {
      deprecatedMarkdown.push(text);
    } else if (tag.tagName.text === "see") {
      seeMarkdown.push(text);
    }
  }
  return { descriptionMarkdown, deprecatedMarkdown, seeMarkdown };
}

const TYPE_PRINTER = ts.createPrinter({ removeComments: true });

function formatTypeTextNode(typeNode: ts.TypeNode, sourceFile: ts.SourceFile): string {
  const printed = TYPE_PRINTER.printNode(ts.EmitHint.Unspecified, typeNode, sourceFile);
  return collapseWhitespace(printed).replace(/^\|\s*/, "");
}

function formatTypeNode(
  param: ts.ParameterDeclaration,
  sourceFile: ts.SourceFile,
  context: string,
): string {
  if (param.type) {
    return formatTypeTextNode(param.type, sourceFile);
  }
  if (param.initializer) {
    if (
      param.initializer.kind === ts.SyntaxKind.TrueKeyword ||
      param.initializer.kind === ts.SyntaxKind.FalseKeyword
    ) {
      return "boolean";
    }
    if (ts.isStringLiteral(param.initializer)) {
      return "string";
    }
    if (ts.isNumericLiteral(param.initializer)) {
      return "number";
    }
  }
  throw new Error(`${context} is missing a type annotation.`);
}
