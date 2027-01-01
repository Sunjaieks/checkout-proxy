import { generate } from '@babel/generator';
import { parse } from '@babel/parser';
import { checkConfig, createReusableFunction } from '../util/sharedUtil.js';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const GENERATE_OPTIONS = {
    comments: true,
    jsescOption: { minimal: true, quotes: 'single' }
};

const NESTED_SCOPE_TYPES = new Set([
    'ArrowFunctionExpression',
    'FunctionExpression',
    'FunctionDeclaration',
    'ObjectMethod',
    'ClassMethod',
    'ClassPrivateMethod',
    'ClassDeclaration',
    'ClassExpression'
]);

/**
 * Recursively walk a Babel AST subtree (typically an outer arrow function's `BlockStatement`)
 * and collect every `ReturnStatement` that belongs directly to that function's own scope.
 *
 * Traversal descends through control-flow statements (`if`/`else`, `switch`, `try`/`catch`, loops,
 * blocks) while stopping at nested function or class boundaries (`NESTED_SCOPE_TYPES`), so `return`
 * statements inside helper functions or inside a returned inner arrow function are NOT collected.
 *
 * @param {object | null | undefined} node - Babel AST node to inspect (e.g. `outerArrow.body`).
 * @param {Array<object>} [returns=[]] - Accumulator array populated with matching `ReturnStatement` AST nodes.
 * @returns {Array<object>} The collected `ReturnStatement` nodes belonging to the current function scope.
 *
 * @example
 * // Given the `BlockStatement` AST for:
 * //   (flag) => {
 * //       const helper = () => { return 123; };   // nested scope -> skipped
 * //       if (flag) {
 * //           return (req) => { return req; };    // outer return #1 collected; inner `return req` skipped
 * //       }
 * //       return (req) => req;                    // outer return #2 collected
 * //   }
 * const outerBody = ast.program.body[0].declarations[0].init.body;
 * const returns = collectOwnReturnStatements(outerBody);
 * // returns.length === 2
 * // returns[0] -> ReturnStatement (argument: ArrowFunctionExpression `(req) => { return req; }`)
 * // returns[1] -> ReturnStatement (argument: ArrowFunctionExpression `(req) => req`)
 *
 * @example
 * // Non-object input or a nested scope boundary node returns an empty array:
 * collectOwnReturnStatements(null)                                // => []
 * collectOwnReturnStatements({ type: 'ArrowFunctionExpression' }) // => []
 */
const collectOwnReturnStatements = (node, returns = []) => {
    if (!node || typeof node !== 'object') return returns;
    if (NESTED_SCOPE_TYPES.has(node.type)) return returns;
    if (node.type === 'ReturnStatement') {
        returns.push(node);
        return returns;
    }
    for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') {
            continue;
        }
        const child = node[key];
        if (Array.isArray(child)) {
            for (const item of child) {
                if (item && typeof item.type === 'string') {
                    collectOwnReturnStatements(item, returns);
                }
            }
        } else if (child && typeof child.type === 'string') {
            collectOwnReturnStatements(child, returns);
        }
    }
    return returns;
};

const isArrowReturningExpression = (expr, constBindings = null, visited = new Set()) => {
    if (!expr) return false;
    // Reject inner `async` arrow functions too (e.g. `() => async (req) => req`): `runHackChain` is
    // synchronous, so returning a `Promise` would corrupt `hackedOptions` / `hackedResponse`.
    if (expr.type === 'ArrowFunctionExpression') return !expr.async;
    if (expr.type === 'ParenthesizedExpression') {
        return isArrowReturningExpression(expr.expression, constBindings, visited);
    }
    if (expr.type === 'SequenceExpression' && expr.expressions?.length > 0) {
        return isArrowReturningExpression(expr.expressions[expr.expressions.length - 1], constBindings, visited);
    }
    if (expr.type === 'ConditionalExpression') {
        return (
            isArrowReturningExpression(expr.consequent, constBindings, visited) &&
            isArrowReturningExpression(expr.alternate, constBindings, visited)
        );
    }
    if (expr.type === 'Identifier' && constBindings && constBindings.has(expr.name) && !visited.has(expr.name)) {
        visited.add(expr.name);
        return isArrowReturningExpression(constBindings.get(expr.name), constBindings, visited);
    }
    return false;
};

const assertArrowReturnsArrowFunction = (outerArrow, functionName) => {
    const fail = () => {
        throw new Error(
            `Hack function "${functionName}" must be an arrow function that returns an arrow function ` +
                `(even without initialization parameters), e.g. "const ${functionName} = () => (requestOptions) => requestOptions".`
        );
    };
    if (!outerArrow || outerArrow.type !== 'ArrowFunctionExpression' || outerArrow.async) {
        fail();
    }
    if (outerArrow.body.type !== 'BlockStatement') {
        if (!isArrowReturningExpression(outerArrow.body)) fail();
        return;
    }
    const constBindings = new Map();
    for (const stmt of outerArrow.body.body) {
        if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const') {
            for (const d of stmt.declarations) {
                if (d.id?.type === 'Identifier' && d.init) {
                    constBindings.set(d.id.name, d.init);
                }
            }
        }
    }
    const returns = collectOwnReturnStatements(outerArrow.body);
    if (returns.length === 0 || !returns.every((ret) => isArrowReturningExpression(ret.argument, constBindings))) {
        fail();
    }
};

/**
 * Validate via Babel AST that a stored hack function body is an arrow function whose return
 * value is an arrow function (even when taking no initialization parameters).
 */
export function validateHackFunctionBodyAst(name, bodySource) {
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    if (!IDENTIFIER.test(trimmedName)) {
        throw new Error(`Hack function name ${JSON.stringify(name)} is not a valid JavaScript identifier.`);
    }
    if (typeof bodySource !== 'string' || !bodySource.trim()) {
        throw new Error(`Hack function "${trimmedName}" has an empty body.`);
    }
    const ast = parse(`const ${trimmedName} = ${bodySource.trim()};`, { sourceType: 'module' });
    for (const node of ast.program.body) {
        if (isTopLevelFunctionKeyword(node)) {
            throw new Error(
                'Top-level "function" keyword definitions are not allowed; define hack functions as arrow functions, e.g. "const myHack = (...args) => (requestOptions) => ...".'
            );
        }
    }
    const statements = ast.program.body.filter((node) => node.type !== 'EmptyStatement');
    if (
        statements.length !== 1 ||
        statements[0].type !== 'VariableDeclaration' ||
        statements[0].declarations.length !== 1 ||
        statements[0].declarations[0].init?.type !== 'ArrowFunctionExpression'
    ) {
        throw new Error(
            `Hack function "${trimmedName}" must be an arrow function that returns an arrow function ` +
                `(even without initialization parameters), e.g. "const ${trimmedName} = () => (requestOptions) => requestOptions".`
        );
    }
    assertArrowReturnsArrowFunction(statements[0].declarations[0].init, trimmedName);
}

/**
 * Validate every stored entry in `reusableHackFunctions.functions` via Babel AST.
 */
export function validateStoredHackFunctions(reusableHackFunctions) {
    const list = Array.isArray(reusableHackFunctions?.functions) ? reusableHackFunctions.functions : [];
    for (const item of list) {
        validateHackFunctionBodyAst(item.name, item.body);
    }
}

/**
 * Parse and validate a full configuration JSON string, running both structural schema checks
 * (`checkConfig` in `sharedUtil.js`) and hack-function Babel AST checks (`validateStoredHackFunctions`).
 */
export function checkAndValidateConfig(configJson) {
    const configObj = checkConfig(configJson);
    validateStoredHackFunctions(configObj.reusableHackFunctions);
    return configObj;
}

const isTopLevelFunctionKeyword = (node) => {
    if (node.type === 'FunctionDeclaration') return true;
    if (node.type === 'ExpressionStatement' && node.expression?.type === 'FunctionExpression') return true;
    if (
        node.type === 'ExportDefaultDeclaration' &&
        (node.declaration?.type === 'FunctionDeclaration' || node.declaration?.type === 'FunctionExpression')
    ) {
        return true;
    }
    const decl = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
    if (decl?.type === 'FunctionDeclaration') return true;
    if (decl?.type === 'VariableDeclaration') {
        return decl.declarations.some((d) => d.init?.type === 'FunctionExpression');
    }
    return false;
};

const extractLeadingComment = (node, sourceCode) => {
    if (node.leadingComments && node.leadingComments.length > 0) {
        const first = node.leadingComments[0];
        const last = node.leadingComments[node.leadingComments.length - 1];
        return sourceCode.slice(first.start, last.end);
    }
    return '';
};

/**
 * Serialize a Babel AST expression node (a hack function's `ArrowFunctionExpression`, i.e. `decl.init`)
 * into the compact `body` string stored in `config.reusableHackFunctions.functions[].body`.
 *
 * Behavior:
 * - Shallow-clones `expressionNode` with `leadingComments: null` and `trailingComments: null` so
 *   outer doc comments (already captured separately as `description`) are not duplicated into `body`.
 * - Preserves comments nested *inside* the function body (`GENERATE_OPTIONS.comments: true`).
 * - Wraps the node in a synthetic `ExpressionStatement` and runs `@babel/generator` with
 *   `minified: true` and single-quoted minimal string escaping (`GENERATE_OPTIONS`), producing a
 *   compact expression statement ending with `;` ready for `createReusableFunction`.
 *
 * @param {object} expressionNode - Babel AST expression node (typically `VariableDeclarator.init`,
 *   an `ArrowFunctionExpression`).
 * @returns {string} Minified JS expression statement string (with trailing `;`), keeping inner comments.
 *
 * @example
 * // Input AST (`decl.init`) parsed from:
 * //   const setPath = (p) => (req) => ({ ...req, path: "/v2" + p });
 * generateMinifiedExpression(decl.init)
 * // => "p=>req=>({...req,path:'/v2'+p});"
 *
 * @example
 * // Input AST (`decl.init`) parsed from a multi-line function with outer & inner comments:
 * //   // top comment (stored separately in `description`)
 * //   const addHdr = (k, v) => (req) => {
 * //       // keep header
 * //       req.headers[k] = v;
 * //       return req;
 * //   }; // trailing comment
 * generateMinifiedExpression(decl.init)
 * // => "(k,v)=>req=>{// keep header\nreq.headers[k]=v;return req};"
 */
const generateMinifiedExpression = (expressionNode) => {
    const exprNode = {
        ...expressionNode,
        leadingComments: null,
        trailingComments: null
    };
    const { code } = generate({ type: 'ExpressionStatement', expression: exprNode }, { ...GENERATE_OPTIONS, minified: true });
    return code;
};

const BODY_FIELD_COMMENT =
    'only passed to hack functions with "useBody" enabled (options.useBody: true); set to any string to replace the body (or null to remove it); leave unchanged or set to undefined to make no change to the body';

const REQUEST_BODY_READONLY_COMMENT =
    'only passed to hack functions with "useBody" enabled (options.useBody: true); read-only in hackResponse (mutations to requestOptions.body are ignored)';

const REQUEST_OPTIONS_DOC_COMMON_LINES = [
    '   * data modal of requestOptions: ',
    "   *       {hostname: string,  // host name of request target. e.g. 'aa.bb.com'",
    "   *        port: string,  // port number of request target. e.g. '443'",
    "   *        path: string,  // full path of request target, start from '/'. e.g. '/cc/dd/ee.js'",
    "   *        method: string,  // http method of request target. e.g. 'GET'",
    "   *        headers: object,  //  object representing a http request header. e.g. \"{'origin': 'aa.bb.com'}",
    "   *        protocol: 'http' | 'https',  // request protocol. e.g. 'https'",
    "   *        proxyUrl: string,  // proxy url. e.g. 'http://xx.yy.com:80'"
];

const REQUEST_OPTIONS_TIMEOUT_COMMENT = 'a number specifying the socket timeout in milliseconds e.g. 5000';

const buildRequestOptionsDoc = ({ includeBody = true, readOnlyBody = false }) =>
    [
        ...REQUEST_OPTIONS_DOC_COMMON_LINES,
        includeBody
            ? `   *        timeout: number,  // ${REQUEST_OPTIONS_TIMEOUT_COMMENT}`
            : `   *        timeout: number}  // ${REQUEST_OPTIONS_TIMEOUT_COMMENT}`,
        ...(includeBody
            ? [`   *        body?: string}  // ${readOnlyBody ? REQUEST_BODY_READONLY_COMMENT : BODY_FIELD_COMMENT}`]
            : [])
    ].join('\n');

const REQUEST_SAMPLE_TEMPLATE = `/**
 * This is a sample function of how to change a request right before sending to target
 * Note: Only arrow function expressions (const myHack = (...args) => ...) are allowed; top-level "function" keyword definitions are not allowed.
 * @param {anyArgs} you can pass any args as a closure for initializing your function
 * @returns {function(requestOptions): modifiedRequestOptions} it is mandatory for nested function to return an object of modified request options 
 */
const __hackRequestSample = (...anyArgs) => (requestOptions) => {
  /**
${buildRequestOptionsDoc({ includeBody: true, readOnlyBody: false })}
   */ 
  return requestOptions;
};
`;

const RESPONSE_SAMPLE_TEMPLATE = `/**
 * This is a sample function of how to change a response right before sending back to browser
 * @param {anyArgs} you can pass any args as a closure for initializing your function as closure
 * @returns {function(requestOptions, originalResponse): modifiedResponse} it is mandatory for nested function to return an object of modified response 
 */
const __hackResponseSample = (...anyArgs) => (requestOptions, originalResponse) => {
  /**
${buildRequestOptionsDoc({ includeBody: true, readOnlyBody: true })}
   * data modal of originalResponse: 
   *       {code: number,  // response http code
   *        headers: object,  //  object representing a http response header. e.g. "{'origin': 'aa.bb.com'}
   *        body?: string}  // ${BODY_FIELD_COMMENT}
   */ 
  return originalResponse;
};
`;

export function getHackFunctionSamples() {
    return {
        request: REQUEST_SAMPLE_TEMPLATE,
        response: RESPONSE_SAMPLE_TEMPLATE
    };
}

/**
 * Parse a multi-function JS source file (such as `hack-function-archieve/useful-hack-functions.js`)
 * into `{ [name]: [description, minifiedBody] }`, skipping `__`-prefixed samples.
 */
export async function compressToObject(sourceCode) {
    const ast = parse(sourceCode, { sourceType: 'module' });

    const functionsObject = {};

    for (const node of ast.program.body) {
        if (isTopLevelFunctionKeyword(node)) {
            throw new Error(
                'Top-level "function" keyword definitions are not allowed; define hack functions as arrow functions, e.g. "const myHack = (...args) => (requestOptions) => ...".'
            );
        }

        let functionName = null;
        let functionExpressionNode = null;

        // `const calc = () => {}`
        if (node.type === 'VariableDeclaration' && node.declarations[0]) {
            const decl = node.declarations[0];
            if (decl.init && decl.init.type === 'ArrowFunctionExpression') {
                functionName = decl.id.name;
                functionExpressionNode = decl.init;
            }
        }

        if (functionName && functionExpressionNode) {
            if (functionName.startsWith('__')) {
                continue;
            }
            const comment = extractLeadingComment(node, sourceCode);
            const code = generateMinifiedExpression(functionExpressionNode);
            functionsObject[functionName] = [comment, code];
        }
    }
    return functionsObject;
}

/**
 * Format a single stored hack function entry (`{ name, description, body }`) into pretty JS code
 * for one per-function Ace editor.
 */
export async function formatSingleHackFunction({ name, description = '', body }) {
    if (typeof name !== 'string' || !IDENTIFIER.test(name.trim())) {
        throw new Error(`Invalid hack function name ${JSON.stringify(name)}.`);
    }
    if (typeof body !== 'string' || !body.trim()) {
        throw new Error(`Hack function "${name}" has an empty body.`);
    }
    const trimmedName = name.trim();
    const comment = typeof description === 'string' ? description : '';
    const raw = `${comment ? `${comment}\n` : ''}const ${trimmedName} = ${body};`;
    const ast = parse(raw, { sourceType: 'module' });
    ast.program.body = ast.program.body.filter((node) => node.type !== 'EmptyStatement');
    const { code } = generate(ast, GENERATE_OPTIONS);
    return `${code}\n`;
}

/**
 * Parse, validate, and minify the JS source of ONE per-function Ace editor into
 * `{ name, description, body }`.
 */
export async function minifySingleHackFunction(sourceCode) {
    if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
        throw new Error(
            'Hack function definition cannot be empty. Define an arrow function, e.g. "const myHack = (...args) => (requestOptions) => ...".'
        );
    }

    const ast = parse(sourceCode, { sourceType: 'module' });

    for (const node of ast.program.body) {
        if (isTopLevelFunctionKeyword(node)) {
            throw new Error(
                'Top-level "function" keyword definitions are not allowed; define hack functions as arrow functions, e.g. "const myHack = (...args) => (requestOptions) => ...".'
            );
        }
    }

    const statements = ast.program.body.filter((node) => node.type !== 'EmptyStatement');
    if (statements.length === 0) {
        throw new Error(
            'Hack function definition cannot be empty. Define an arrow function, e.g. "const myHack = (...args) => (requestOptions) => ...".'
        );
    }
    if (statements.length > 1) {
        throw new Error('Each editor must contain exactly one arrow function definition.');
    }

    const node = statements[0];
    if (node.type !== 'VariableDeclaration' || node.declarations.length !== 1) {
        throw new Error(
            'Each editor must contain exactly one arrow function definition, e.g. "const myHack = (...args) => ...".'
        );
    }

    const decl = node.declarations[0];
    if (decl.id?.type !== 'Identifier' || decl.init?.type !== 'ArrowFunctionExpression') {
        throw new Error(
            'Hack function must be an arrow function expression, e.g. "const myHack = (...args) => (requestOptions) => ...".'
        );
    }

    const functionName = decl.id.name;
    if (functionName.startsWith('__')) {
        throw new Error(`Hack function name "${functionName}" must not start with "__" — please rename the sample function.`);
    }

    assertArrowReturnsArrowFunction(decl.init, functionName);

    const description = extractLeadingComment(node, sourceCode);
    const body = generateMinifiedExpression(decl.init);

    let instance;
    try {
        instance = createReusableFunction(body);
    } catch (e) {
        throw new Error(`Hack function "${functionName}" cannot be instantiated: ${(e && e.message) || String(e)}`);
    }
    if (typeof instance !== 'function') {
        throw new Error(`Hack function "${functionName}" does not evaluate to a function.`);
    }

    return { name: functionName, description, body };
}

/**
 * Format `config.reusableHackFunctions` (`{ functions: [...] }`) into per-function editor items
 * plus the request/response sample templates.
 */
export async function formatHackFunctionsList(reusableHackFunctions) {
    if (reusableHackFunctions !== undefined && reusableHackFunctions !== null) {
        if (typeof reusableHackFunctions !== 'object' || Array.isArray(reusableHackFunctions)) {
            throw new Error('Invalid reusableHackFunctions: expected an object of the form { "functions": [ ... ] }.');
        }
        const unknownKeys = Object.keys(reusableHackFunctions).filter((key) => key !== 'functions');
        if (unknownKeys.length > 0) {
            throw new Error(
                `Invalid reusableHackFunctions: unexpected key(s) ${unknownKeys.join(', ')}. Expected { "functions": [ ... ] }.`
            );
        }
        if (reusableHackFunctions.functions !== undefined && !Array.isArray(reusableHackFunctions.functions)) {
            throw new Error('Invalid reusableHackFunctions.functions: must be an array.');
        }
    }

    const list = Array.isArray(reusableHackFunctions?.functions) ? reusableHackFunctions.functions : [];
    const items = [];
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new Error(`Invalid reusableHackFunctions.functions[${i}]: expected an object.`);
        }
        const source = await formatSingleHackFunction({
            name: entry.name,
            description: entry.description ?? '',
            body: entry.body
        });
        items.push({
            name: entry.name.trim(),
            description: typeof entry.description === 'string' ? entry.description : '',
            body: entry.body,
            useBody: entry?.options?.useBody === true,
            source
        });
    }

    return {
        items,
        samples: getHackFunctionSamples()
    };
}

/**
 * Validate and minify the list of items collected from the `hack functions` UI tab into the
 * stored v4 `reusableHackFunctions` structure `{ functions: [...] }`.
 *
 * Each item is either:
 *   - `{ source, useBody, displayName? }` (an expanded/mounted editor) -> compiled & minified
 *   - `{ name, description, body, useBody }` (an untouched collapsed item) -> validated as-is
 *
 * Throws an Error with `err.failedIndex` pointing to the offending item on failure.
 */
export async function minifyHackFunctionsList(items) {
    if (!Array.isArray(items)) {
        throw new Error('Hack functions payload must be an array.');
    }

    const functions = [];
    const seenNames = new Set();

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const useBody = item?.useBody === true;
        try {
            let entry;
            if (typeof item?.source === 'string') {
                entry = await minifySingleHackFunction(item.source);
            } else {
                const name = typeof item?.name === 'string' ? item.name.trim() : '';
                if (!IDENTIFIER.test(name)) {
                    throw new Error(`Hack function name ${JSON.stringify(item?.name)} is not a valid JavaScript identifier.`);
                }
                if (name.startsWith('__')) {
                    throw new Error(`Hack function name "${name}" must not start with "__" — please rename the sample function.`);
                }
                const description = typeof item?.description === 'string' ? item.description : '';
                const body = typeof item?.body === 'string' ? item.body.trim() : '';
                if (!body) {
                    throw new Error(`Hack function "${name}" has an empty body.`);
                }
                validateHackFunctionBodyAst(name, body);
                const instance = createReusableFunction(body);
                if (typeof instance !== 'function') {
                    throw new Error(`Hack function "${name}" does not evaluate to a function.`);
                }
                entry = { name, description, body };
            }

            if (seenNames.has(entry.name)) {
                throw new Error(`Duplicate hack function name "${entry.name}". Each function must have a unique name.`);
            }
            seenNames.add(entry.name);

            functions.push({
                name: entry.name,
                description: entry.description,
                body: entry.body,
                options: {
                    useBody
                }
            });
        } catch (err) {
            const label = item?.displayName || item?.name || '';
            const wrapped = new Error(`Function #${i + 1}${label ? ` ("${label}")` : ''}: ${err.message}`);
            wrapped.failedIndex = i;
            throw wrapped;
        }
    }

    return { functions };
}
