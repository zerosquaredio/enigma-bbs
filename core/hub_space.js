/* jslint node: true */
'use strict';

//  ENiGMA½
const { MenuModule } = require('./menu_module.js');
const HubSpace = require('./atproto/hub_space.js');
const { pipeToAnsi } = require('./color_codes.js');
const { wordWrapText } = require('./word_wrap.js');

//  deps
const async = require('async');
const moment = require('moment');

exports.moduleInfo = {
    name: 'Hub Space',
    desc: "The hub's common space: who is where, and its chat room",
    author: 'zerosquaredio',
};

//
//  The hub's common space inside the board (F19; core/atproto/hub_space.js):
//  who is around on the hub's boards and in its chat room, kept up to date
//  while the member watches, and the room itself. Members who confirmed this
//  board at the hub can talk there; others can watch who is around.
//
//  Needs atProto.hub.presence, and the member shown on the hub (Hub Presence).
//
//  Views: MT1 who is where, MT2 the chat log, ET3 what to say, TL4 status.
//
//  Commands, typed where you talk: /mute and /unmute someone (for yourself
//  only, as on the hub's page), /mutes, /report someone to the hub's admin,
//  and /help. Voice (the hub's build_voice.md step 3): /voice text|audio|both,
//  what you get of others' voices; /listen, the hub's page that plays them
//  in a browser beside the terminal.
//
//  Places (hub H23, F24): the hub's world as a MUD. What you say is heard in
//  the place you stand in; /look, /go (or an exit's name, as /north),
//  /approach, /who, /channels, /join, /leave, /me, and #channel text.
//  /use lists the live objects here to use, /use NAME what one does, and
//  /use NAME ACTION [arg=value ...] does it (the hub's
//  build_object_actions.md): the hub checks who may, the object decides.
//

const FormIds = {
    main: 0,
};

const MciViewIds = {
    map: 1,
    chatLog: 2,
    input: 3,
    status: 4,
};

//  the map is drawn again at most this often, however busy the hub is
const RedrawMs = 1000;

exports.getModule = class HubSpaceModule extends MenuModule {
    constructor(options) {
        super(options);
        this.setConfigWithExtraArgs(options);
        this.config.maxScrollbackLines = this.config.maxScrollbackLines || 300;

        this.live = null;
        this.chat = null;
        this.redrawTimer = null;
        this.lastRedraw = 0;
        this.statusText = { live: '', chat: '' };

        Object.assign(this.menuMethods, {
            sendChatMessage: (formData, extraArgs, cb) => {
                const input = this.getView('main', MciViewIds.input);
                const text = input ? input.getData() : '';
                if (text && ('/' === text.trim()[0] || '#' === text.trim()[0])) {
                    this.command(text.trim());
                } else if (text && this.chat) {
                    this.chat.send(text);
                } else if (text) {
                    this.addLine('|08You can only watch from here.');
                }
                if (input) {
                    input.clearText();
                }
                return cb(null);
            },
            movementKeyPressed: (formData, extraArgs, cb) => {
                const log = this.getView('main', MciViewIds.chatLog);
                if (log && formData.key) {
                    if ('page up' === formData.key.name) {
                        log.keyPressPageUp();
                    } else if ('page down' === formData.key.name) {
                        log.keyPressPageDown();
                    }
                }
                this.viewControllers.main.switchFocus(MciViewIds.input);
                return cb(null);
            },
            quit: (formData, extraArgs, cb) => this.prevMenu(cb),
        });
    }

    initSequence() {
        async.series(
            [
                callback => this.beforeArt(callback),
                callback =>
                    this.displayArtAndPrepViewController(
                        'main',
                        FormIds.main,
                        { clearScreen: true },
                        callback
                    ),
            ],
            err => {
                if (err) {
                    this.client.log.warn(
                        { error: err.message },
                        'Hub space could not start'
                    );
                } else {
                    this.startSpace();
                }
                this.finishedLoading();
            }
        );
    }

    startSpace() {
        const found = HubSpace.memberQuery(this.client.user);
        this.found = found;
        if (!found.settings) {
            this.setStatus('live', '');
            this.drawMap(`|07${HubSpace.pipeSafe(found.reason, 400)}`);
            return;
        }

        //  a chat room: no idle logoff while they watch, unless the sysop
        //  sets one (as MRC does)
        const idle = parseInt(this.config.idleLogoutSeconds, 10);
        if (!isNaN(idle) && idle >= 60) {
            this.client.overrideIdleLogoutSeconds(idle);
        } else {
            this.client.stopIdleMonitor();
        }

        this.live = new HubSpace.HubLive(found.settings, found.query);
        this.live.on('change', () => {
            this.redrawSoon();
            this.arrived();
        });
        this.live.on('notice', text =>
            this.addLine(`|08${HubSpace.pipeSafe(text, 300)}`)
        );
        this.live.on('acted', text => this.addLine(`|03${HubSpace.pipeSafe(text, 300)}`));
        this.live.on('moved', m => this.moved(m));
        this.live.on('status', text =>
            this.setStatus('live', 'live' === text ? '' : text)
        );
        this.live.on('ended', text => {
            //  what was shown no longer holds
            clearTimeout(this.redrawTimer);
            this.live = null;
            this.setStatus('live', '');
            this.drawMap(`|07${HubSpace.pipeSafe(text, 400)}`);
        });
        this.live.start();
        this.drawMap(HubSpace.renderMap(this.live.model, this.mapSize()));
        this.addLine('|08Type |07/help|08 for what you can do here.');

        if (!found.did) {
            this.addLine('|08Members with a linked Bluesky account can talk here.');
            return;
        }
        this.chat = new HubSpace.HubChat(found.settings, found.query);
        this.chat.on('status', text => {
            if ('connected' === text) {
                this.setStatus('chat', '');
                //  where they stand is said when the model has it
                this.arrived();
            } else {
                this.setStatus('chat', text);
            }
        });
        this.chat.on('message', m => this.addMessage(m));
        this.chat.on('notice', text => this.addLine(`|08${HubSpace.pipeSafe(text)}`));
        this.chat.on('ended', text => {
            this.addLine(`|08${HubSpace.pipeSafe(text, 300)}`);
            this.setStatus('chat', '');
            this.chat = null;
        });
        this.chat.start();
    }

    leave() {
        this.left = true;
        clearTimeout(this.redrawTimer);
        if (this.live) {
            this.live.stop();
            this.live = null;
        }
        if (this.chat) {
            this.chat.stop();
            this.chat = null;
        }
        this.client.restoreIdleLogoutSeconds();
        this.client.startIdleMonitor();
        return super.leave();
    }

    //  ── Commands ──

    command(text) {
        const word = text.split(/\s+/, 1)[0].toLowerCase();
        const rest = text.slice(word.length).trim();
        if ('#' === word[0]) {
            return this.chat
                ? this.chat.send(rest, { room: word })
                : this.addLine('|08You can only watch from here.');
        }
        switch (word) {
            case '/mute':
                return this.mute(rest);
            case '/unmute':
                return this.unmute(rest);
            case '/mutes':
                return this.listMutes();
            case '/report':
                return this.report(rest);
            case '/look':
            case '/l':
                return this.look(rest);
            case '/who':
            case '/users':
                return this.who();
            //  moderation in Resonite's words (the hub's plan H48), where the
            //  member has the say: the hub reads the rest and acts
            case '/kick':
            case '/ban':
            case '/unban':
            case '/silence':
            case '/unsilence':
            case '/respawn':
            case '/role':
                return this.moderate(word.slice(1), rest);
            case '/go':
                return rest
                    ? this.move('go', { exit: rest })
                    : this.addLine('|08Go which way?');
            case '/approach':
            case '/near':
                return this.approach(rest);
            case '/use':
                return this.use(rest);
            case '/me':
                return this.chat
                    ? this.chat.send(rest, { action: true })
                    : this.addLine('|08You can only watch from here.');
            case '/channels':
                return this.listChannels();
            case '/join':
            case '/leave':
                return this.chat
                    ? this.chat.channel(rest, '/join' === word)
                    : this.addLine('|08You can only watch from here.');
            case '/voice':
                return this.voice(rest.toLowerCase());
            case '/roomsound':
                return this.roomSound(rest.toLowerCase());
            case '/listen':
                return this.listen();
            case '/help':
                return this.help();
        }
        //  the hub's own commands (building, the hub's build_building.md
        //  step 3c): forwarded as typed, the hub saying what it did
        if (this.live && (this.live.commands || []).some(c => `/${c.name}` === word)) {
            return this.move('build', { text });
        }
        //  an exit's name, as /north
        const zone = this.live && this.live.model.myZone();
        const exit = word.slice(1);
        if (
            zone &&
            exit &&
            (zone.exits || []).some(x => String(x.name).startsWith(exit))
        ) {
            return this.move('go', { exit });
        }
        return this.help();
    }

    help() {
        [
            '|07/look |08[name]      the place you are in, or who is in it',
            '|07/go |08exit          go out by an exit (or just |07/north|08, ...)',
            '|07/approach |08name    walk up to someone or something here',
            '|07/who               |08who is where',
            '|07/use |08[name action] use something here: |07/use |08lists them',
            '|07/me |08waves         an emote',
            '|07/channels          |08the hub-wide channels; |07/join |08or |07/leave |08one',
            '|07#channel |08text     talk on a channel you joined',
            '|07/mute |08name        hide someone from yourself, here and on the hub',
            '|07/unmute |08name      show them again',
            '|07/mutes             |08who you muted',
            "|07/report |08name what  tell the hub's admin, with what was just said",
            "|07/voice |08text|audio|both  others' voices as lines, as sound, or both",
            "|07/voice spoken |08on|off  others' typed lines spoken to you, or not",
            "|07/listen            |08the hub's page that plays voices, for a browser",
            '|07/roomsound |08off|on|30 [1h]  voices here off, on, or lowered, where you have the say',
            '|08Where you have the say (the hub says what it did):',
            '|07/kick |08name        send them out of the place',
            '|07/ban |08name [7d] [why]  keep them out (for good unless a time)',
            '|07/unban |08name       let them back in',
            '|07/silence |08name [soft] [1h] [why]  turn their sound off (soft: starts silenced in each place)',
            '|07/unsilence |08name   let them be heard again',
            '|07/respawn |08name     put them back where one comes in',
            "|07/role |08name spectator|guest|builder|moderator  may look not build, or as anyone; an owner's builder or moderator here",
        ].forEach(line => this.addLine(line));
        //  the hub's own commands, as it explains them
        const hub = (this.live && this.live.commands) || [];
        if (hub.length) {
            this.addLine('|08The hub also reads, where you may build:');
            for (const c of hub) {
                this.addLine(
                    `|07${HubSpace.pipeSafe(c.usage, 60)}|08  ${HubSpace.pipeSafe(c.about, 80)}`
                );
            }
        }
    }

    //  ── Places (hub H23) ──

    move(kind, fields) {
        if (!this.chat) {
            return this.addLine('|08You can only watch from here.');
        }
        if (!this.live || !this.live.send(kind, fields)) {
            this.addLine('|08Not connected to the hub just now; try again.');
        }
    }

    approach(rest) {
        const model = this.live && this.live.model;
        if (!rest) {
            return this.move('approach', { near: null });
        }
        const found = model && model.findHere(rest);
        if (!found) {
            return this.addLine(
                `|08Nothing here called |07${HubSpace.pipeSafe(rest, 40)}|08.`
            );
        }
        this.move('approach', { near: found });
    }

    //  Using a live object (the hub's build_object_actions.md §4): its name
    //  is the start of its title, of one word or several; an action that
    //  asks first is done by saying it again
    use(rest) {
        const model = this.live && this.live.model;
        if (!model) {
            return this.addLine('|08Not connected to the hub just now; try again.');
        }
        const safe = (t, n) => HubSpace.pipeSafe(String(t || ''), n);
        const zone = model.myZone();
        const all = [...model.state.entities.values()].filter(
            e => 'object' === e.type && (e.actions || []).length
        );
        const words = rest.split(/\s+/).filter(Boolean);
        if (!words.length) {
            const here = all.filter(e => !zone || e.zone === zone.id);
            return this.addLine(
                here.length
                    ? `|08To use: ${here.map(e => `|07${safe(e.title, 40)}`).join('|08, ')}|08. |07/use |08name lists what each does.`
                    : '|08Nothing here to use.'
            );
        }
        let found = null;
        let after = [];
        for (let n = words.length; n > 0 && !found; n--) {
            const want = words.slice(0, n).join(' ').toLowerCase();
            found = all.find(e => String(e.title).toLowerCase().startsWith(want)) || null;
            after = words.slice(n);
        }
        if (!found) {
            return this.addLine(`|08Nothing to use called |07${safe(rest, 40)}|08.`);
        }
        const Who = {
            anyone: 'anyone',
            here: 'anyone here',
            near: 'anyone near it',
            owner: 'its owner',
            handlers: 'those who look after it',
        };
        if (!after.length) {
            this.addLine(`|07${safe(found.title, 60)}|08:`);
            return found.actions.forEach(a => {
                const args = Object.keys(a.args || {});
                this.addLine(
                    `|07  ${safe(a.name, 24)}${args.length ? `|08 ${args.map(k => `${safe(k, 24)}=...`).join(' ')}` : ''}|08  ${safe(a.label, 40)}, for ${Who[a.who] || 'someone'}`
                );
            });
        }
        const action = found.actions.find(a => a.name === after[0].toLowerCase());
        if (!action) {
            return this.addLine(
                `|07${safe(found.title, 60)} |08can't do |07${safe(after[0], 24)}|08.`
            );
        }
        const names = Object.keys(action.args || {});
        const args = {};
        for (let i = 1; i < after.length; i++) {
            const eq = after[i].indexOf('=');
            if (eq > 0) {
                args[after[i].slice(0, eq)] = after[i].slice(eq + 1);
            } else if (1 === names.length) {
                args[names[0]] = after.slice(i).join(' ');
                break;
            } else {
                return this.addLine(
                    `|08Say which: ${names.map(k => `|07${safe(k, 24)}=...`).join(' ')}|08.`
                );
            }
        }
        const said = `${found.id} ${JSON.stringify([action.name, args])}`;
        if (
            action.confirm &&
            (!this.asked ||
                this.asked.said !== said ||
                Date.now() - this.asked.at > 30000)
        ) {
            this.asked = { said, at: Date.now() };
            return this.addLine(
                `|07${safe(action.confirm, 80)} |08Say it again to do it.`
            );
        }
        this.asked = null;
        this.move('use', { object: found.id, action: action.name, args });
    }

    //  When the member's place changes (they arrive, or go), say where
    arrived() {
        const zone = this.live && this.live.model.myZone();
        if (zone && zone.id !== this.shownZone) {
            this.shownZone = zone.id;
            this.look();
        }
    }

    look(rest) {
        const model = this.live && this.live.model;
        const zone = model && model.myZone();
        if (!zone) {
            return this.addLine(
                this.chat
                    ? "|08You aren't standing anywhere yet."
                    : '|08Only those who can talk stand in the world.'
            );
        }
        const safe = (t, n) => HubSpace.pipeSafe(String(t || ''), n);
        if (rest) {
            const found = model.findHere(rest);
            if (!found) {
                return this.addLine(`|08Nobody here called |07${safe(rest, 40)}|08.`);
            }
            const object = model.state.entities.get(found);
            if (object && 'object' === object.type) {
                return this.lookAt(object);
            }
            //  something a builder made: where it is, in the hub's words
            if (object && 'built' === object.type) {
                this.addLine(
                    `|07${object.draft ? '|08(draft) |07' : ''}${safe(object.said, 400)}`
                );
                if (object.description) {
                    this.addLine(`|07${safe(object.description, 1000)}`);
                }
                return;
            }
            const s = model.standing(found);
            return this.addLine(
                `|07${safe(model.nameOf(found), 60)}|08${s && s.near ? `, by ${safe(model.nameOf(s.near), 60)}` : found.startsWith('person:') ? ', at the entrance' : ''}.`
            );
        }
        this.addLine(`|11${safe(zone.title, 60)}`);
        if (zone.description) {
            this.addLine(`|07${safe(zone.description, 1000)}`);
        }
        //  voices lowered or off here, by its owners: told on arriving and looking
        const sound = HubSpace.soundText(zone.sound);
        if (sound) {
            this.addLine(`|14${safe(sound, 200)}`);
        }
        const exits = (zone.exits || []).map(x => {
            const to = model.state.entities.get(x.to);
            return `|07${safe(x.name, 24)}|08${to ? ` (${safe(to.title, 40)})` : ''}`;
        });
        this.addLine(
            exits.length
                ? `|08Ways out: ${exits.join('|08, ')}|08.`
                : '|08No ways out but leaving.'
        );
        const others = model.inZone(zone.id).filter(p => p.person !== model.you);
        this.addLine(
            others.length
                ? `|08Here: ${others
                      .map(
                          p =>
                              `|07${safe(model.nameOf(p.person), 40)}|08${(model.state.entities.get(p.person) || {}).drafting ? ' (building)' : ''}${p.near ? ` (by ${p.near === model.you ? 'you' : safe(model.nameOf(p.near), 40)})` : ''}`
                      )
                      .join('|08, ')}|08.`
                : '|08Nobody else is here.'
        );
        //  mobs here, by their own line (the hub's build_mobs.md §4)
        for (const e of model.state.entities.values()) {
            if ('object' === e.type && e.mob && e.zone === zone.id) {
                this.addLine(`|07${safe(e.mob.short, 100)}`);
            }
        }
        //  what builders made here, each where it is in the hub's words
        for (const e of model.state.entities.values()) {
            if ('built' === e.type && e.zone === zone.id) {
                this.addLine(`|07${e.draft ? '|08(draft) |07' : ''}${safe(e.said, 400)}`);
            }
        }
        const boards = [...model.state.entities.values()].filter(
            e => 'leaf' === e.type && e.zone === zone.id
        );
        if (boards.length) {
            this.addLine(
                `|08Boards: |07${boards.map(b => safe(b.title || b.name, 40)).join('|08, |07')}`
            );
        }
    }

    //  A live object looked at: its values in words, and a chessboard's
    //  board, black at the foot for someone seated at black alone
    lookAt(o) {
        const model = this.live.model;
        const safe = (t, n) => HubSpace.pipeSafe(String(t || ''), n);
        if (o.mob) {
            this.addLine(`|07${safe(o.title, 60)}|08: ${safe(o.mob.long, 1000)}`);
        }
        this.addLine(
            `|07${safe(o.title, 60)}|08: ${safe(HubSpace.describeObject(o), 300)}`
        );
        const v = o.values || {};
        const me = model.nameOf(model.you).replace(/^@/, '');
        const seat = s => ('string' === typeof s ? s.replace(/^@/, '') : '');
        const board = HubSpace.gridText(o, {
            turned: !!me && seat(v.black) === me && seat(v.white) !== me,
        });
        (board || []).forEach(line => this.addLine(line));
        //  its clocks, as they stand, and the latest moves, as many as fit a
        //  line
        const clocks = board ? HubSpace.clocksText(v, Date.now()) : '';
        if (clocks) {
            this.addLine(`|08Clocks: |07${safe(clocks, 80)}`);
        }
        const moves = board ? HubSpace.movesText(v) : '';
        if (moves) {
            const said = moves + ('string' === typeof v.result ? ` ${v.result}` : '');
            this.addLine(
                `|08Moves: |07${safe(said.length > 70 ? `...${said.slice(-67)}` : said, 80)}`
            );
        }
        if ((o.actions || []).length) {
            this.addLine(`|07/use ${safe(o.title, 40)} |08lists what it does.`);
        }
    }

    who() {
        const model = this.live && this.live.model;
        const zones = model ? model.zones() : [];
        if (!zones.length) {
            return this.addLine('|08This hub has no places.');
        }
        for (const z of zones) {
            const people = model
                .inZone(z.id)
                .map(p => HubSpace.pipeSafe(model.nameOf(p.person), 40));
            this.addLine(
                `|11${HubSpace.pipeSafe(z.title, 40)}|08: ${people.length ? `|07${people.join('|08, |07')}` : 'nobody'}`
            );
        }
    }

    listChannels() {
        const channels =
            this.chat && this.chat.ticket ? this.chat.ticket.channels || [] : [];
        if (!channels.length) {
            return this.addLine('|08This hub has no channels.');
        }
        this.addLine(
            `|08Channels: ${channels
                .map(
                    c =>
                        `|07${HubSpace.pipeSafe(c, 40)}${this.chat.channels.has(String(c).toLowerCase()) ? '|08 (joined)' : ''}`
                )
                .join('|08, ')}`
        );
    }

    //  Who arrives, leaves, or walks up to the member, in their place
    moved(m) {
        const model = this.live && this.live.model;
        const zone = model && model.myZone();
        if (!zone || !m || (m.person && m.person === model.you)) {
            return;
        }
        if (m.object) {
            return this.mobMoved(m, zone);
        }
        const who = `|07${HubSpace.pipeSafe(model.nameOf(m.person), 40)}|08`;
        const fromHere = m.from && m.from.zone === zone.id;
        const toHere = m.to && m.to.zone === zone.id;
        const way = near =>
            near && String(near).startsWith('exit:')
                ? ` from the ${HubSpace.pipeSafe(String(near).slice(5), 24)}`
                : '';
        if (toHere && !fromHere) {
            this.addLine(`${who} ${m.from ? `arrives${way(m.to.near)}` : 'steps in'}.`);
        } else if (fromHere && !toHere) {
            this.addLine(
                `${who} ${m.to ? `leaves${m.exit ? ` by the ${HubSpace.pipeSafe(m.exit, 24)}` : ''}` : 'steps out'}.`
            );
        } else if (fromHere && toHere && m.to.near === model.you) {
            this.addLine(`${who} walks up to you.`);
        }
    }

    //  A mob coming and going (the hub's build_mobs.md §4)
    mobMoved(m, zone) {
        const model = this.live.model;
        const name = `|07${HubSpace.pipeSafe(String(m.title || 'Something'), 60)}|08`;
        const fromHere = m.from && m.from.zone === zone.id;
        const toHere = m.to && m.to.zone === zone.id;
        if (toHere && !fromHere) {
            const way =
                m.to.near && String(m.to.near).startsWith('exit:')
                    ? ` from the ${HubSpace.pipeSafe(String(m.to.near).slice(5), 24)}`
                    : '';
            this.addLine(
                `${name} ${m.from ? `comes in${way}` : 'is here'}${m.moderated ? ', sent here' : ''}.`
            );
        } else if (fromHere && !toHere) {
            this.addLine(
                `${name} ${m.to ? `goes off${m.exit ? ` by the ${HubSpace.pipeSafe(m.exit, 24)}` : ''}` : 'is gone'}${m.moderated ? ', sent away' : ''}.`
            );
        } else if (fromHere && toHere && m.to.near === model.you) {
            this.addLine(`${name} comes up to you.`);
        } else if (
            fromHere &&
            toHere &&
            m.to.near &&
            m.to.near !== (m.from && m.from.near)
        ) {
            this.addLine(
                `${name} goes over to |07${HubSpace.pipeSafe(model.nameOf(m.to.near), 40)}|08.`
            );
        }
    }

    //  Everyone shown here but the member: on the map, and in the room
    people() {
        const out = this.live ? this.live.model.people() : [];
        for (const p of this.chat ? this.chat.inRoom() : []) {
            if (!out.some(o => o.id === p.id)) {
                out.push(p);
            }
        }
        return out;
    }

    //  A call to the hub for this member; cb(body) on success, else the
    //  hub's reason is shown
    call(method, path, body, cb) {
        const { settings, query } = this.found || {};
        if (!settings) {
            return this.addLine('|08This board is not connected to a hub.');
        }
        HubSpace.hubCall(settings, query, method, path, body).then(
            ({ status, body: reply }) => {
                if (this.left) {
                    return;
                }
                if (status >= 200 && status < 300) {
                    return cb(reply);
                }
                this.addLine(
                    `|08${HubSpace.pipeSafe(reply.error || 'The hub did not take that.', 300)}`
                );
            },
            () => {
                if (!this.left) {
                    this.addLine('|08The hub could not be reached; try again.');
                }
            }
        );
    }

    mute(rest) {
        const found = HubSpace.findPerson(this.people(), rest);
        if (!found || found.rest) {
            return this.addLine('|08Type |07/mute|08 and a name as it is shown here.');
        }
        const label = HubSpace.pipeSafe(found.person.label, 60);
        this.call(
            'POST',
            HubSpace.MutePath,
            { person: found.person.id, mute: true },
            () => {
                this.addLine(
                    `|08Muted |07${label}|08: hidden from you, here and on the hub.`
                );
                if (this.chat) {
                    this.chat.refreshPeople();
                }
            }
        );
    }

    unmute(rest) {
        this.call('GET', HubSpace.MutesPath, null, body => {
            const mutes = (Array.isArray(body.mutes) ? body.mutes : []).map(m => ({
                id: m.person,
                label: m.label,
            }));
            const found = HubSpace.findPerson(mutes, rest);
            if (!found || found.rest) {
                return this.addLine(
                    '|08Type |07/unmute|08 and a name from |07/mutes|08.'
                );
            }
            const label = HubSpace.pipeSafe(found.person.label, 60);
            this.call(
                'POST',
                HubSpace.MutePath,
                { person: found.person.id, mute: false },
                () => {
                    this.addLine(`|08Unmuted |07${label}|08.`);
                    if (this.chat) {
                        this.chat.refreshPeople();
                    }
                }
            );
        });
    }

    //  ── Voice (the hub's build_voice.md step 3) ──

    //  What the member gets of others' voices: their words as lines here
    //  (text), the sound alone on the listening page (audio), or both
    //  whether others' typed lines are spoken (the hub's build_voice.md §2e)
    spokenText(on) {
        return on
            ? "|08Others' typed lines are spoken to you on the listening page (|07/listen|08). |07/voice spoken off|08 stops it."
            : "|08Others' typed lines aren't spoken to you. |07/voice spoken on|08 starts it.";
    }

    voice(choice) {
        const Hearing = {
            text: 'as lines here only',
            audio: 'as sound only, on the listening page (/listen)',
            both: 'as lines here, and as sound on the listening page (/listen)',
        };
        const now = this.chat && this.chat.hear;
        const spoken = this.chat && 'boolean' === typeof this.chat.speak;
        if (!choice) {
            this.addLine(
                now
                    ? `|08You get voices ${Hearing[now] || Hearing.both}. |07/voice text|08, |07audio|08 or |07both|08 changes it.`
                    : '|08This hub has no voice, or you can only watch from here.'
            );
            return spoken ? this.addLine(this.spokenText(this.chat.speak)) : undefined;
        }
        const typed = /^spoken(?:\s+(on|off))?$/.exec(choice);
        if (typed && spoken) {
            if (!typed[1]) {
                return this.addLine(this.spokenText(this.chat.speak));
            }
            return this.call(
                'POST',
                HubSpace.VoicePath,
                { speak: 'on' === typed[1] },
                body => {
                    if (this.chat) {
                        this.chat.speak =
                            'boolean' === typeof body.speak
                                ? body.speak
                                : 'on' === typed[1];
                    }
                    this.addLine(
                        this.spokenText(this.chat ? this.chat.speak : 'on' === typed[1])
                    );
                }
            );
        }
        if (!Hearing[choice]) {
            return this.addLine(
                `|08Type |07/voice text|08, |07/voice audio|08 or |07/voice both|08${spoken ? '; |07/voice spoken on|08 or |07off|08' : ''}.`
            );
        }
        this.call('POST', HubSpace.VoicePath, { hear: choice }, body => {
            const hear = Hearing[body.hear] ? body.hear : choice;
            if (this.chat) {
                this.chat.hear = hear;
            }
            this.addLine(`|08You get voices ${Hearing[hear]}.`);
        });
    }

    //  A room's own sound (the hub's build_voice.md §2f part 6), where the
    //  member has the say: /roomsound off, on, or 30 (%), with a time (1h,
    //  2h, 1d); alone, what it is now
    roomSound(arg) {
        const words = String(arg || '')
            .split(/\s+/)
            .filter(Boolean);
        if (!words.length) {
            const zone = this.live && this.live.model.myZone();
            const now = zone && HubSpace.soundText(zone.sound);
            return this.addLine(
                now
                    ? `|08${HubSpace.pipeSafe(now, 200)}`
                    : '|08Voices here are as they are. |07/roomsound off|08, |07/roomsound 30|08 or |07/roomsound on|08 changes it, where you have the say.'
            );
        }
        const what = words[0].replace(/%$/, '');
        const lasting = words[1] || 'forever';
        if (!['1h', '2h', '1d', 'forever'].includes(lasting)) {
            return this.addLine(
                '|08For how long: |071h|08, |072h|08, |071d|08, or leave it out.'
            );
        }
        const body = { for: lasting };
        if ('off' === what) {
            body.off = true;
        } else if ('on' === what) {
            body.volume = 100;
        } else if (/^\d{1,3}$/.test(what) && Number(what) <= 100) {
            body.volume = Number(what);
        } else {
            return this.addLine(
                '|08Type |07/roomsound off|08, |07/roomsound on|08 or |07/roomsound 30|08 (a percentage), then a time if you like: |071h|08, |072h|08, |071d|08.'
            );
        }
        this.call('POST', HubSpace.RoomSoundPath, body, reply =>
            this.addLine(`|08${HubSpace.pipeSafe(String(reply.said || 'Done.'), 200)}`)
        );
    }

    //  A moderation command (the hub's plan H48): /kick, /ban, /unban,
    //  /silence, /unsilence, /respawn, then a name as shown here (or an
    //  @handle), and for a ban or a silence a time and why. The hub reads
    //  it, acts where the member has the say, and says what it did
    moderate(command, rest) {
        if (!rest) {
            return this.addLine(
                `|08Type |07/${command}|08 and a name as it is shown here.`
            );
        }
        this.call('POST', HubSpace.ModeratePath, { command, text: rest }, reply =>
            this.addLine(`|08${HubSpace.pipeSafe(String(reply.said || 'Done.'), 300)}`)
        );
    }

    //  Where to hear them: the hub's listening page, in a browser signed in
    //  as the member (a terminal plays no live sound)
    listen() {
        const { settings } = this.found || {};
        if (!settings) {
            return this.addLine('|08This board is not connected to a hub.');
        }
        this.addLine(
            `|08Open |07${HubSpace.pipeSafe(settings.origin, 200)}/listen|08 in a browser, signed in at the hub as you: it plays the voices of the place you stand in, follows you as you move, and lets you talk.`
        );
    }

    listMutes() {
        this.call('GET', HubSpace.MutesPath, null, body => {
            const mutes = Array.isArray(body.mutes) ? body.mutes : [];
            if (!mutes.length) {
                return this.addLine('|08You have muted nobody.');
            }
            this.addLine(
                `|08Muted: |07${mutes
                    .map(m => HubSpace.pipeSafe(m.label, 60))
                    .join('|08, |07')}`
            );
        });
    }

    report(rest) {
        const found = HubSpace.findPerson(this.people(), rest);
        if (!found || !found.rest) {
            return this.addLine(
                '|08Type |07/report|08, their name as shown here, then what happened.'
            );
        }
        const label = HubSpace.pipeSafe(found.person.label, 60);
        this.call(
            'POST',
            HubSpace.ReportPath,
            { person: found.person.id, note: found.rest.slice(0, 1000) },
            () =>
                this.addLine(
                    `|08Reported |07${label}|08 to the hub's admin, with what was said here lately.`
                )
        );
    }

    mapSize() {
        const view = this.getView('main', MciViewIds.map);
        const dimens = (view && view.dimens) || {};
        return { width: dimens.width || 76, height: dimens.height || 8 };
    }

    //  At most once a RedrawMs, the last change winning
    redrawSoon() {
        if (this.redrawTimer) {
            return;
        }
        const wait = Math.max(0, this.lastRedraw + RedrawMs - Date.now());
        this.redrawTimer = setTimeout(() => {
            this.redrawTimer = null;
            this.lastRedraw = Date.now();
            if (this.live) {
                this.drawMap(HubSpace.renderMap(this.live.model, this.mapSize()));
            }
        }, wait);
    }

    drawMap(pipeText) {
        const view = this.getView('main', MciViewIds.map);
        if (view) {
            view.setPipeText(pipeText, () => {
                view.redraw();
                this.typeHere();
            });
        }
    }

    setStatus(which, text) {
        this.statusText[which] = text;
        const view = this.getView('main', MciViewIds.status);
        if (view) {
            const shown = [this.statusText.live, this.statusText.chat]
                .filter(Boolean)
                .join(' ');
            view.setText(HubSpace.clean(shown, 200));
            this.typeHere();
        }
    }

    addMessage(m) {
        const when = moment(m.time || undefined);
        const time = (when.isValid() ? when : moment()).format('HH:mm');
        const color = m.own ? '|14' : '|11';
        const channel = m.channel ? `|03[${HubSpace.pipeSafe(m.channel, 33)}] ` : '';
        if (m.action) {
            return this.addLine(
                `|08${time} ${channel}|07* ${color}${HubSpace.pipeSafe(m.label, 60)} |07${HubSpace.pipeSafe(m.text, 1000)}`
            );
        }
        this.addLine(
            `|08${time} ${channel}${color}${HubSpace.pipeSafe(m.label, 60)}|08: |07${HubSpace.pipeSafe(m.text, 1000)}`
        );
    }

    //  A line of pipe-coded text in the chat log, wrapped to it
    addLine(pipeText) {
        const log = this.getView('main', MciViewIds.chatLog);
        if (!log) {
            return;
        }
        const width = (log.dimens && log.dimens.width) || 76;
        const { wrapped } = wordWrapText(pipeText, { width, pipeCodeSupport: true });
        for (const line of wrapped) {
            log.addText(pipeToAnsi(line, this.client), { scrollMode: 'end' });
            if (log.getLineCount() > this.config.maxScrollbackLines) {
                log.deleteLine(0);
            }
        }
        this.typeHere();
    }

    //  the cursor back where the member types
    typeHere() {
        if (this.viewControllers.main) {
            this.viewControllers.main.switchFocus(MciViewIds.input);
        }
    }
};
