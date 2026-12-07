'use strict';

const { strict: assert } = require('assert');

const configModule = require('../core/config.js');

const Ticket = 'A'.repeat(20) + 'b_-'.repeat(7) + 'c'.repeat(2);
const BoardAddress = 'https://coolbbs.hub.example.net';

let testConfig;
const baseConfig = () => ({
    debug: { assertsEnabled: false },
    atProto: {
        enabled: true,
        hub: {
            url: 'https://hub.example.net/',
            name: 'CoolBBS',
            token: 'hub_secret',
            signOn: true,
            presence: { enabled: true },
        },
        webSignIn: { enabled: false, allowedOrigins: [] },
    },
    contentServers: {
        web: { domain: 'bbs.example', https: { enabled: true, port: 443 } },
    },
});

const lookUp = (HubSignOn, headers) =>
    new Promise(resolve =>
        HubSignOn.identityForConnection(headers, (err, id) => resolve(id))
    );

describe('Sign-on from the hub', () => {
    let previousConfigGet;
    let HubSignOn;
    let asked;

    //  the hub's answer to a redeem, and what it was asked
    const hubSays = (status, body) =>
        HubSignOn._setFetch((url, options) => {
            asked.push({ url, options });
            return Promise.resolve({
                ok: status >= 200 && status < 300,
                status,
                text: () => Promise.resolve(JSON.stringify(body)),
            });
        });

    const headers = (over = {}) =>
        Object.assign(
            { cookie: `other=1; hub_signon=${Ticket}`, origin: BoardAddress },
            over
        );

    before(() => {
        previousConfigGet = configModule._pushTestConfig({});
        configModule.get = () => testConfig;
        [
            '../core/web_util.js',
            '../core/atproto/hub_presence.js',
            '../core/atproto/web_sign_in.js',
            '../core/atproto/hub_sign_on.js',
        ].forEach(m => delete require.cache[require.resolve(m)]);
        HubSignOn = require('../core/atproto/hub_sign_on.js');
    });

    after(() => configModule._popTestConfig(previousConfigGet));

    beforeEach(() => {
        testConfig = baseConfig();
        asked = [];
        hubSays(200, { did: 'did:plc:alice', handle: 'alice.test' });
    });

    it('is on only when the sysop turns it on, with the hub settings complete', () => {
        assert.equal(Ticket.length, 43);
        assert.equal(HubSignOn.isEnabled(), true);
        testConfig.atProto.hub.signOn = false;
        assert.equal(HubSignOn.isEnabled(), false);
        testConfig.atProto.hub.signOn = true;
        testConfig.atProto.hub.token = '';
        assert.equal(HubSignOn.isEnabled(), false);
        testConfig.atProto.hub.token = 'hub_secret';
        testConfig.atProto.enabled = false;
        assert.equal(HubSignOn.isEnabled(), false);
    });

    it("knows the board's address at its hub", () => {
        assert.equal(HubSignOn.boardOrigin(), BoardAddress);
        testConfig.atProto.hub.url = 'http://127.0.0.1:7210';
        assert.equal(HubSignOn.boardOrigin(), null, 'a development hub');
    });

    it('finds a ticket only in its own cookie, and only a well-formed one', () => {
        assert.equal(HubSignOn.ticketOf(headers()), Ticket);
        assert.equal(HubSignOn.ticketOf({ cookie: 'hub_signon=short' }), null);
        assert.equal(HubSignOn.ticketOf({ cookie: `hub_signonx=${Ticket}` }), null);
        assert.equal(HubSignOn.ticketOf({}), null);
    });

    it('asks the hub whom the ticket is for, with the token, following no redirects', async () => {
        const who = await lookUp(HubSignOn, headers());
        assert.deepEqual(who, {
            did: 'did:plc:alice',
            handle: 'alice.test',
            portal: null,
            viaHub: true,
        });
        assert.equal(asked.length, 1);
        assert.equal(
            asked[0].url,
            'https://hub.example.net/xrpc/nexus.cyberspace.board.signOn'
        );
        assert.equal(asked[0].options.method, 'POST');
        assert.equal(asked[0].options.redirect, 'error');
        assert.equal(asked[0].options.headers.Authorization, 'Bearer hub_secret');
        assert.deepEqual(JSON.parse(asked[0].options.body), {
            bbs: 'coolbbs',
            ticket: Ticket,
        });
    });

    it('carries the portal they came through, if the hub names a good one', async () => {
        hubSays(200, { did: 'did:plc:alice', handle: 'alice.test', portal: 'awake mud' });
        assert.equal((await lookUp(HubSignOn, headers())).portal, 'awake mud');
        hubSays(200, { did: 'did:plc:alice', handle: 'alice.test', portal: 'Bad!' });
        assert.equal((await lookUp(HubSignOn, headers())).portal, null);
        hubSays(200, { did: 'did:plc:alice', handle: 'alice.test', portal: 7 });
        assert.equal((await lookUp(HubSignOn, headers())).portal, null);
    });

    it("takes no ticket on a connection from another site's page", async () => {
        for (const origin of [
            'https://evil.example',
            'https://otherbbs.hub.example.net',
            undefined,
        ]) {
            assert.equal(
                await lookUp(HubSignOn, headers({ origin })),
                null,
                String(origin)
            );
        }
        assert.equal(asked.length, 0);
        //  the board's own web address counts too
        assert.ok(await lookUp(HubSignOn, headers({ origin: 'https://bbs.example' })));
    });

    it('is nobody when the hub refuses the ticket, or answers oddly', async () => {
        hubSays(404, { error: 'No such ticket.' });
        assert.equal(await lookUp(HubSignOn, headers()), null);
        hubSays(200, { did: 'not a did' });
        assert.equal(await lookUp(HubSignOn, headers()), null);
        hubSays(200, { did: 'did:plc:alice' });
        assert.deepEqual(await lookUp(HubSignOn, headers()), {
            did: 'did:plc:alice',
            handle: null,
            portal: null,
            viaHub: true,
        });
        HubSignOn._setFetch(() => Promise.reject(new Error('down')));
        assert.equal(await lookUp(HubSignOn, headers()), null);
    });

    it('asks about its sign-on session when there is no ticket, as on a reconnect', async () => {
        const Session = 'S'.repeat(43);
        const only = headers({ cookie: `hub_signon_session=${Session}` });
        assert.equal(HubSignOn.sessionOf(only), Session);
        assert.equal(HubSignOn.carriesSignOn(only), true);
        assert.equal(
            HubSignOn.carriesSignOn({ cookie: 'hub_signon_session=short' }),
            false
        );
        assert.deepEqual(await lookUp(HubSignOn, only), {
            did: 'did:plc:alice',
            handle: 'alice.test',
            portal: null,
            viaHub: true,
        });
        assert.deepEqual(JSON.parse(asked[0].options.body), {
            bbs: 'coolbbs',
            session: Session,
        });

        //  both: the ticket first, and the session only if the hub refuses it
        asked = [];
        const both = headers({
            cookie: `hub_signon=${Ticket}; hub_signon_session=${Session}`,
        });
        assert.ok(await lookUp(HubSignOn, both));
        assert.equal(asked.length, 1, 'the ticket was enough');
        assert.equal(JSON.parse(asked[0].options.body).ticket, Ticket);

        asked = [];
        HubSignOn._setFetch((url, options) => {
            asked.push({ url, options });
            const body = JSON.parse(options.body);
            const ok = !!body.session;
            return Promise.resolve({
                ok,
                status: ok ? 200 : 404,
                text: () =>
                    Promise.resolve(
                        JSON.stringify(ok ? { did: 'did:plc:alice' } : { error: 'No.' })
                    ),
            });
        });
        assert.equal((await lookUp(HubSignOn, both)).did, 'did:plc:alice');
        assert.deepEqual(
            asked.map(a => Object.keys(JSON.parse(a.options.body)).sort().join()),
            ['bbs,ticket', 'bbs,session']
        );

        //  and not from another site's page
        asked = [];
        assert.equal(
            await lookUp(
                HubSignOn,
                headers({ cookie: only.cookie, origin: 'https://evil.example' })
            ),
            null
        );
        assert.equal(asked.length, 0);
    });

    it('is nobody while off, or with no ticket', async () => {
        assert.equal(await lookUp(HubSignOn, headers({ cookie: 'other=1' })), null);
        testConfig.atProto.hub.signOn = false;
        assert.equal(await lookUp(HubSignOn, headers()), null);
        assert.equal(asked.length, 0);
    });
});
