const WebHandlerModule = require('../../../web_handler_module');
const { Errors } = require('../../../enig_error');
const EngiAssert = require('../../../enigma_assert');
const Config = require('../../../config').get;
const Log = require('../../../logger').log;
const AtProtoOAuth = require('../../../atproto/oauth_client');
const WebSignIn = require('../../../atproto/web_sign_in');
const BrowserHandoff = require('../../../browser_handoff');
const Splash = require('../../../atproto/splash');
const Portraits = require('../../../atproto/portraits');
const Manifest = require('../../../atproto/manifest');
const {
    CallbackRoutePath,
    ClientMetadataRoutePath,
    JwksRoutePath,
    ClientModes,
} = require('../../../atproto/const');

// deps
const _ = require('lodash');

exports.moduleInfo = {
    name: 'AtProto',
    desc: 'AT Protocol (Bluesky) login routes',
    author: 'zerosquaredio',
    packageName: 'codes.l33t.enigma.web.handler.atproto',
};

//
//  Routes for AT login: the OAuth callback the member's account host
//  redirects to after they approve, and (through core/browser_handoff.js)
//  the short link the terminal shows them. In public client mode, also the
//  client metadata document and public signing keys that account hosts
//  fetch. With atProto.webSignIn.enabled, also the web sign-in start page
//  and sign-out (core/atproto/web_sign_in.js), whose OAuth callbacks come
//  here too. Enabled with contentServers.web.handlers.atProto.enabled, and
//  needs atProto.enabled.
//
const DefaultRateLimit = { windowMs: 10 * 60 * 1000, maxRequests: 20 };
const DefaultSignInRateLimit = { windowMs: 10 * 60 * 1000, maxRequests: 60 };

exports.getModule = class AtProtoWebHandler extends WebHandlerModule {
    constructor() {
        super();
    }

    init(webServer, cb) {
        this.webServer = webServer;
        EngiAssert(webServer, 'AT Protocol Web Handler init without webServer');

        if (!AtProtoOAuth.isEnabled()) {
            Log.warn(
                'contentServers.web.handlers.atProto is enabled but atProto.enabled is not; AT login routes not added'
            );
            return cb(null);
        }

        this.webServer.addRoute({
            method: 'GET',
            path: new RegExp(`^${_.escapeRegExp(CallbackRoutePath)}(\\?.*)?$`),
            handler: this._callbackHandler.bind(this),
        });

        if (ClientModes.Public === _.get(Config(), 'atProto.oauth.clientMode')) {
            [
                [ClientMetadataRoutePath, () => AtProtoOAuth.getClientMetadata()],
                [JwksRoutePath, () => AtProtoOAuth.getJwks()],
            ].forEach(([routePath, getDocument]) => {
                this.webServer.addRoute({
                    method: 'GET',
                    path: new RegExp(`^${_.escapeRegExp(routePath)}$`),
                    handler: (req, resp) => this._jsonHandler(resp, getDocument()),
                });
            });
        }

        //  the board's splash screen, for its hub (core/atproto/splash.js):
        //  only the file its splash is now, by its hash, and only while the
        //  sysop lets the hub show it; and members' portraits
        //  (core/atproto/portraits.js), the gallery's files by their hashes;
        //  and every file the board's manifest lists (core/atproto/manifest.js)
        if (AtProtoOAuth.isPublishingEnabled() || Portraits.isEnabled()) {
            this.webServer.addRoute({
                method: 'GET',
                path: /^\/assets\/[0-9a-f]{64}$/,
                handler: (req, resp) => this._assetHandler(req, resp),
            });
            //  the same, by its name in the hub's leaf protocol
            //  (core/atproto/hub_protocols.js): as /assets/<sha256>
            this.webServer.addRoute({
                method: 'GET',
                path: /^\/xrpc\/nexus\.cyberspace\.leaf\.getFile\?sha256=[0-9a-f]{64}$/,
                handler: (req, resp) => {
                    req.url = `/assets/${req.url.slice(-64)}`;
                    resp.setHeader(
                        'Cyberspace-Protocol',
                        require('../../../atproto/hub_protocols.js').Leaf
                    );
                    return this._assetHandler(req, resp);
                },
            });
        }

        if (WebSignIn.isEnabled()) {
            const route = (method, routePath, fn) =>
                this.webServer.addRoute({
                    method,
                    path: new RegExp(`^${_.escapeRegExp(routePath)}(\\?.*)?$`),
                    handler: (req, resp) => {
                        if (this._checkSignInRateLimit(req, resp)) {
                            return fn(this.webServer, req, resp);
                        }
                    },
                });
            route('GET', WebSignIn.SignInRoutePath, WebSignIn.routeStartPage);
            route('POST', WebSignIn.SignInRoutePath, WebSignIn.routeSignIn);
            route('POST', WebSignIn.SignOutRoutePath, WebSignIn.routeSignOut);
        }

        return BrowserHandoff.registerRoutes(cb);
    }

    //  A member's portrait from the board's gallery, by its hash; else the
    //  board's own art (_splashHandler)
    _assetHandler(req, resp) {
        const match = Splash.AssetPathRe.exec(req.url);
        if (!match) {
            return this.webServer.fileNotFound(resp);
        }
        return Portraits.lookup(match[1], found => {
            if (found) {
                return this._sendAsset(resp, found.body, found.mediaType);
            }
            //  a file the board's manifest lists (core/atproto/manifest.js)
            return Manifest.lookup(match[1], listed =>
                listed
                    ? this._sendAsset(resp, listed.body, listed.mediaType)
                    : this._splashHandler(req, resp)
            );
        });
    }

    _sendAsset(resp, body, mediaType) {
        return this.webServer.ok(resp, body, {
            'Content-Type': mediaType,
            'Content-Length': String(body.length),
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
        });
    }

    //  The board's splash screen while the sysop lets the hub show it, or the
    //  emblem the sysop names: only the file each is now, by its hash
    _splashHandler(req, resp) {
        const match = Splash.AssetPathRe.exec(req.url);
        let account = null;
        try {
            account = require('../../../atproto/publishing').getBoardAccount();
        } catch (e) {
            //  no account: nothing to offer
        }
        if (!match || !account) {
            return this.webServer.fileNotFound(resp);
        }
        //  the splash only as the sysop agreed to it, by its hash (an
        //  agreement from before that, 'adopt', is settled when the listing
        //  is next published, which names the file)
        const offered = kind =>
            'splash' === kind
                ? true === account.splashShown && match[1] === account.splashSha256
                : 'emblem' === kind && Splash.emblemNamed();
        return Splash.lookup(match[1], found => {
            const body = found && offered(found.kind) ? found.body : null;
            if (!body) {
                return this.webServer.fileNotFound(resp);
            }
            return this._sendAsset(resp, body, 'text/x-ansi');
        });
    }

    _checkSignInRateLimit(req, resp) {
        const rateLimit = _.get(
            Config(),
            'contentServers.web.rateLimits.atProtoSignIn',
            DefaultSignInRateLimit
        );
        return this.webServer.checkRateLimit(req, resp, 'atProtoSignIn', rateLimit);
    }

    //  |document| is null until AT support has started
    _jsonHandler(resp, document) {
        if (!document) {
            return this.webServer.serviceUnavailable(resp);
        }
        return this.webServer.ok(resp, JSON.stringify(document), {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=600',
        });
    }

    _callbackHandler(req, resp) {
        const rateLimit = _.get(
            Config(),
            'contentServers.web.rateLimits.atProtoCallback',
            DefaultRateLimit
        );
        if (!this.webServer.checkRateLimit(req, resp, 'atProtoCallback', rateLimit)) {
            return;
        }

        //  AT support starts after the web server, and may have failed to
        if (!AtProtoOAuth.isReady()) {
            return this.webServer.serviceUnavailable(resp);
        }

        const queryIndex = req.url.indexOf('?');
        const query = queryIndex > -1 ? req.url.slice(queryIndex + 1) : '';

        AtProtoOAuth.handleCallback(query, (err, result) => {
            //  A browser signing in on the board's own page, not a terminal
            const state = err ? err.state : _.get(result, 'state');
            if (WebSignIn.ownsState(state)) {
                return WebSignIn.completeSignIn(this.webServer, req, resp, err, result);
            }

            if (err) {
                //  The library returns the handoff id we gave as |state|
                //  when it knows it, e.g. when the member pressed Deny
                if (_.isString(err.state)) {
                    BrowserHandoff.fail(
                        err.state,
                        Errors.AccessDenied('Login not approved')
                    );
                }
                Log.info({ error: err.message }, 'AT login callback failed');
                return this._page(
                    resp,
                    400,
                    'Login Not Completed',
                    'The login was not completed. Return to your terminal to try again.'
                );
            }

            if (!BrowserHandoff.complete(result.state, { did: result.did })) {
                return this._page(
                    resp,
                    410,
                    'Link Expired',
                    'This login expired or was already used. Return to your terminal and start again.'
                );
            }

            return this._page(
                resp,
                200,
                'Login Approved',
                'Login approved. You can close this window and return to your terminal.'
            );
        });
    }

    _page(resp, code, title, text) {
        const headers = {
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
        };
        if (200 !== code) {
            return this.webServer.respondWithError(resp, code, text, title, headers);
        }

        const body = `<!doctype html>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <title>${title}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
    </head>
    <body>
        <article>
            <h2>${text}</h2>
        </article>
    </body>
</html>`;
        return this.webServer.ok(
            resp,
            body,
            Object.assign({ 'Content-Type': 'text/html' }, headers)
        );
    }
};
