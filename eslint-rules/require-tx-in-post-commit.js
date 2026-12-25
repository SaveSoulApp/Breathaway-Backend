// @ts-check
'use strict';

/**
 * @fileoverview ESLint rule: require-tx-in-post-commit
 *
 * Prevents accidental immediate execution of post-commit callbacks by flagging:
 *   1. Calls to `enqueuePostCommit(arg, ...)` or `flushPostCommit(arg)` inside a
 *      `runInTransactionWithPostCommit(..., (tx) => ...)` callback that pass
 *      anything other than the transaction's `tx` parameter.
 *   2. Calls to `enqueuePostCommit(...)` or `flushPostCommit(...)` passing
 *      `this.prisma`, `prisma`, `undefined`, or `null` directly instead of a
 *      `TransactionClient`.
 */

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Ensure `enqueuePostCommit` / `flushPostCommit` receives the active transaction `tx` client rather than `this.prisma` or `undefined`',
    },
    messages: {
      useTxParam:
        "Pass the transaction client '{{ txName }}' to {{ fnName }}() instead of '{{ actual }}' so callbacks defer until commit.",
      avoidDirectPrismaClient:
        'Avoid passing `{{ actual }}` directly to {{ fnName }}(); pass a `TransactionClient` (`tx`) from `runInTransactionWithPostCommit` to defer side effects until commit.',
    },
    schema: [],
  },

  create(context) {
    const POST_COMMIT_FNS = new Set(['enqueuePostCommit', 'flushPostCommit']);
    /** @type {Array<{ node: import('estree').Node, txName: string | null }>} */
    const txCallbackStack = [];

    /**
     * @param {import('estree').Node} expr
     * @returns {string}
     */
    function describeClientArg(expr) {
      if (expr.type === 'Identifier') return expr.name;
      if (
        expr.type === 'MemberExpression' &&
        expr.object.type === 'ThisExpression' &&
        expr.property.type === 'Identifier'
      ) {
        return `this.${expr.property.name}`;
      }
      if (expr.type === 'Literal') return String(expr.value);
      return expr.type;
    }

    /**
     * @param {import('estree').Node} expr
     * @returns {boolean}
     */
    function isUnmanagedClientLiteral(expr) {
      if (expr.type === 'Identifier') {
        return expr.name === 'undefined' || expr.name === 'prisma';
      }
      if (expr.type === 'Literal' && expr.value === null) {
        return true;
      }
      return (
        expr.type === 'MemberExpression' &&
        expr.object.type === 'ThisExpression' &&
        expr.property.type === 'Identifier' &&
        expr.property.name === 'prisma'
      );
    }

    /**
     * @param {import('estree').Node} fnNode
     * @returns {string | null}
     */
    function getFirstParamName(fnNode) {
      if (
        (fnNode.type === 'ArrowFunctionExpression' ||
          fnNode.type === 'FunctionExpression') &&
        fnNode.params.length > 0 &&
        fnNode.params[0].type === 'Identifier'
      ) {
        return fnNode.params[0].name;
      }
      return null;
    }

    /**
     * @param {import('estree').Node} node
     */
    function pushIfTxCallback(node) {
      if (
        node.parent &&
        node.parent.type === 'CallExpression' &&
        node.parent.callee.type === 'Identifier' &&
        node.parent.callee.name === 'runInTransactionWithPostCommit' &&
        node.parent.arguments[1] === node
      ) {
        txCallbackStack.push({ node, txName: getFirstParamName(node) });
      }
    }

    /**
     * @param {import('estree').Node} node
     */
    function popIfTxCallback(node) {
      const top = txCallbackStack[txCallbackStack.length - 1];
      if (top && top.node === node) {
        txCallbackStack.pop();
      }
    }

    return {
      ArrowFunctionExpression: pushIfTxCallback,
      'ArrowFunctionExpression:exit': popIfTxCallback,
      FunctionExpression: pushIfTxCallback,
      'FunctionExpression:exit': popIfTxCallback,

      CallExpression(node) {
        if (
          node.callee.type !== 'Identifier' ||
          !POST_COMMIT_FNS.has(node.callee.name)
        ) {
          return;
        }

        const fnName = node.callee.name;
        const clientArg = node.arguments[0];
        if (!clientArg) return;

        const currentTx = txCallbackStack[txCallbackStack.length - 1];
        if (currentTx && currentTx.txName) {
          if (
            clientArg.type !== 'Identifier' ||
            clientArg.name !== currentTx.txName
          ) {
            context.report({
              node: clientArg,
              messageId: 'useTxParam',
              data: {
                txName: currentTx.txName,
                fnName,
                actual: describeClientArg(clientArg),
              },
            });
          }
          return;
        }

        if (isUnmanagedClientLiteral(clientArg)) {
          context.report({
            node: clientArg,
            messageId: 'avoidDirectPrismaClient',
            data: {
              fnName,
              actual: describeClientArg(clientArg),
            },
          });
        }
      },
    };
  },
};

module.exports = {
  rules: {
    'require-tx-in-post-commit': rule,
  },
};
