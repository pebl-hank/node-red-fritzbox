'use strict';
// "fritz-tr064": call any action of the TR-064 interface (network, WLAN, internet connection, telephony …).
// Reading is always possible; changes only if the config node allows TR-064 changes.
// Service and action chosen in the node cannot be replaced by the message; empty fields can be filled by it.

const { findClient, handleInput } = require('../lib/node-input');
const { isResetAction } = require('../lib/reset-guard');
const { isReadAction } = require('../lib/tr064');

module.exports = function (RED) {
    /** The TR-064 node. */
    function FritzTr064Node(config) {
        RED.nodes.createNode(this, config);
        const client = findClient(RED, this, config);
        if (!client) {
            return;
        }
        handleInput(this, async (msg) => {
            const service = config.service || msg.service;
            const action = config.action || msg.action;
            if (typeof service !== 'string' || typeof action !== 'string' || !service || !action) {
                throw new Error(RED._('fritz-tr064.errors.nothingChosen'));
            }
            msg.payload = await client.call(service, action, msg.payload);
            return action;
        });
    }

    RED.nodes.registerType('fritz-tr064', FritzTr064Node);

    /** Editor endpoint: answer with the result of work(client) for a deployed box. */
    function answerFromBox(request, response, work) {
        const box = RED.nodes.getNode(request.params.id);
        if (!box || typeof box.getTr064 !== 'function') {
            response.json({ ok: false, key: 'notDeployed' });
            return;
        }
        work(box.getTr064())
            .then((result) => response.json(Object.assign({ ok: true }, result)))
            .catch((error) => response.json({ ok: false, key: 'failed', params: { message: error.message } }));
    }

    /** Services of the box for the selection in the editor. No login needed. */
    RED.httpAdmin.get('/fritz-tr064/:id/services', RED.auth.needsPermission('fritz-tr064.read'), (request, response) => {
        answerFromBox(request, response, async (client) => ({
            services: (await client.getServices()).map((service) => service.type),
        }));
    });

    /** Actions of one service with their values. No login needed. */
    RED.httpAdmin.get('/fritz-tr064/:id/actions', RED.auth.needsPermission('fritz-tr064.read'), (request, response) => {
        answerFromBox(request, response, async (client) => {
            const actions = await client.getActions(String(request.query.service || ''));
            return {
                actions: actions.filter((action) => !isResetAction(action.name)).map((action) => ({
                    name: action.name,
                    onlyReads: isReadAction(action.name),
                    inputs: action.inputs,
                    outputs: action.outputs,
                })),
            };
        });
    });
};
