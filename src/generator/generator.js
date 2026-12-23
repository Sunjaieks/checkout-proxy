import { generate } from '@babel/generator';
import { parse } from '@babel/parser';
import { BODY_HACK_NAME_SUFFIX } from '../util/sharedUtil.js';

const GENERATE_OPTIONS = {
    comments: true,
    jsescOption: { minimal: true, quotes: 'single' }
};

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
        let functionExpressionNode = null; // The node representing the function expression
        let commentSourceNode = node; // The node to check for leading comments

        // `const calc = () => {}`
        if (node.type === 'VariableDeclaration' && node.declarations[0]) {
            const decl = node.declarations[0];
            if (decl.init && decl.init.type === 'ArrowFunctionExpression') {
                functionName = decl.id.name;
                functionExpressionNode = decl.init; // The expression is the initializer
                commentSourceNode = node;
            }
        }

        if (functionName && functionExpressionNode) {
            if (functionName.startsWith('__')) {
                continue;
            }
            // 1. extract comment
            let comment = '';
            if (commentSourceNode.leadingComments && commentSourceNode.leadingComments.length > 0) {
                const commentNode = commentSourceNode.leadingComments[0];
                comment = sourceCode.slice(commentNode.start, commentNode.end);
            }

            // 2. generate minified function expression while keeping comments inside body
            const exprNode = {
                ...functionExpressionNode,
                leadingComments: null,
                trailingComments: null
            };
            const { code } = generate(
                { type: 'ExpressionStatement', expression: exprNode },
                { ...GENERATE_OPTIONS, minified: true }
            );

            functionsObject[functionName] = [comment, code];
        }
    }
    return functionsObject;
}

export async function restoreFromCompressedObject(compressedObject) {
    const codeParts = [];
    for (const [name, data] of Object.entries(compressedObject)) {
        const [comment, funcExpression] = Array.isArray(data) ? data : ['', data];
        let fullFunctionString = '';
        if (comment) {
            fullFunctionString += `${comment}\n`;
        }
        fullFunctionString += `const ${name} = ${funcExpression};`;
        codeParts.push(fullFunctionString);
    }

    const sampleComment1 = `/**
 * This is a sample function of how to change a request right before sending to target
 * Note: Only arrow function expressions (const myHack = (...args) => ...) are allowed; top-level "function" keyword definitions are not allowed.
 * @param {anyArgs} you can pass any args as a closure for initializing your function
 * @returns {function(requestOptions): modifiedRequestOptions} it is mandatory for nested function to return an object of modified request options 
 */`;
    const bodyFieldComment = `only passed to hack functions whose name ends with '${BODY_HACK_NAME_SUFFIX}' (case-sensitive); set to any string to replace the body (or null to remove it); leave unchanged or set to undefined to make no change to the body`;
    const sampleExpression1 = `const __hackRequestSample = (...anyArgs) => (requestOptions) => {
  /**
   * data modal of requestOptions: 
   *       {hostname: string,  // host name of request target. e.g. 'aa.bb.com'
   *        port: string,  // port number of request target. e.g. '443'
   *        path: string,  // full path of request target, start from '/'. e.g. '/cc/dd/ee.js'
   *        method: string,  // http method of request target. e.g. 'GET'
   *        headers: object,  //  object representing a http request header. e.g. "{'origin': 'aa.bb.com'}
   *        protocol: 'http' | 'https',  // request protocol. e.g. 'https'
   *        proxyUrl: string,  // proxy url. e.g. 'http://xx.yy.com:80'
   *        timeout: number,  // a number specifying the socket timeout in milliseconds e.g. 5000
   *        body?: string}  // ${bodyFieldComment}
   */ 
  return requestOptions;
}`;

    const sampleComment2 = `/**
 * This is a sample function of how to change a response right before sending back to browser
 * @param {anyArgs} you can pass any args as a closure for initializing your function as closure
 * @returns {function(requestOptions, originalResponse): modifiedResponse} it is mandatory for nested function to return an object of modified response 
 */`;
    const sampleExpression2 = `const __hackResponseSample = (...anyArgs) => (requestOptions, originalResponse) => {
  /**
   * data modal of requestOptions: same as the one in function of __hackRequestSample (without body)
   * data modal of originalResponse: 
   *       {code: number,  // response http code
   *        headers: object,  //  object representing a http response header. e.g. "{'origin': 'aa.bb.com'}
   *        body?: string}  // ${bodyFieldComment}
   */ 
  return originalResponse;
}`;

    return codeParts.reduce((acc, cur) => {
        const ast = parse(cur, { sourceType: 'module' });
        ast.program.body = ast.program.body.filter((node) => node.type !== 'EmptyStatement');
        const { code } = generate(ast, GENERATE_OPTIONS);
        return acc + `${code}\n\n`;
    }, `${sampleComment1}\n${sampleExpression1}\n\n${sampleComment2}\n${sampleExpression2}\n\n`);
}
