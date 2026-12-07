/* jslint node: true */
'use strict';

//  ENiGMA½
const { MenuModule } = require('./menu_module.js');
const HubPresence = require('./atproto/hub_presence.js');
const Portraits = require('./atproto/portraits.js');
const ansi = require('./ansi_term.js');

//  deps
const async = require('async');
const _ = require('lodash');
const fs = require('graceful-fs');
const paths = require('path');

exports.moduleInfo = {
    name: 'Hub Portrait Config',
    desc: 'Choose your portrait on the hub',
    author: 'zerosquaredio',
};

//
//  For a logged in user: their portrait on the board's hub, from the board's
//  gallery (core/atproto/portraits.js). They pick one from the list, see it
//  drawn, and choose to offer it always, or only while they are on this
//  board; or none. The sysop can give them one made for them (oputil.js
//  atproto portrait), which is listed for them first.
//
//  Forms:
//    menu:   MT1 status, VM2 the portraits ("none" first)
//    choose: TL1 the portrait's name, VM2 [as long as they're logged in to
//            the hub (always), only while on this BBS (on-leaf), cancel]
//

const FormIds = {
    menu: 0,
    choose: 1,
};

const MciViewIds = {
    menu: {
        status: 1,
        list: 2,
    },
    choose: {
        name: 1,
        answer: 2,
    },
};

const Messages = {
    notEnabled: 'This board does not offer portraits to its hub.',
    none: 'You have no portrait here.',
    current: (name, available) =>
        `Your portrait: ${name}, ${
            Portraits.Available.onLeaf === available
                ? "your icon on the hub's map only while you're logged in to this BBS."
                : "your icon on the hub's map as long as you're logged in to the hub."
        }`,
    missing: name => `Your portrait (${name}) is no longer here: pick another.`,
    empty: 'The board has no portraits to choose from yet.',
    notShown:
        'You are not shown on the hub now (Hub Presence), so it is not offered there.',
    confirm: 'If you confirmed this board at the hub, choose it on your page there too.',
    pick: 'Pick one to see it, or "none".',
    image: name => `${name} is a picture (PNG): the hub shows it as it is.`,
    failed: 'That did not work. Try again, or press ESC to go back.',
};

const NoneItem = '(none)';

exports.getModule = class HubPortraitConfigModule extends MenuModule {
    constructor(options) {
        super(options);
        this.setConfigWithExtraArgs(options);
        this.choices = [];
        this.picked = null;

        Object.assign(this.menuMethods, {
            pick: (formData, extraArgs, cb) => this.pick(formData, cb),
            choose: (formData, extraArgs, cb) => this.choose(formData, cb),
            cancel: (formData, extraArgs, cb) => this.showMenu(null, cb),
        });
    }

    initSequence() {
        async.series(
            [
                callback => this.beforeArt(callback),
                callback => this.showMenu(null, callback),
            ],
            () => this.finishedLoading()
        );
    }

    isEnabled() {
        return HubPresence.isEnabled() && Portraits.isEnabled();
    }

    //  The list, with |extra| above the status
    showMenu(extra, cb) {
        this.removeViewController('menu');
        this.removeViewController('choose');
        const user = this.client.user;
        const load = next =>
            this.isEnabled() ? Portraits.choices(user, next) : next([]);
        load(choices => {
            this.choices = choices;
            this.displayArtAndPrepViewController(
                'menu',
                FormIds.menu,
                { clearScreen: true },
                err => {
                    if (err) {
                        return cb(err);
                    }
                    const list = this.getView('menu', MciViewIds.menu.list);
                    if (list) {
                        const current = Portraits.portraitOf(user);
                        list.setItems([NoneItem].concat(choices.map(c => this.label(c))));
                        const at = _.findIndex(choices, c => c.name === current);
                        list.setFocusItemIndex(at + 1);
                        list.redraw();
                    }
                    this.showStatus(extra);
                    return cb(null);
                }
            );
        });
    }

    label(choice) {
        return choice.name.startsWith(`${Portraits.MembersDir}/`)
            ? `${paths.basename(choice.name)} (made for you)`
            : choice.name;
    }

    statusText() {
        if (!this.isEnabled()) {
            return Messages.notEnabled;
        }
        const user = this.client.user;
        const current = Portraits.portraitOf(user);
        const lines = [];
        if (!current) {
            lines.push(Messages.none);
        } else if (_.find(this.choices, c => c.name === current)) {
            lines.push(Messages.current(current, Portraits.availableOf(user)));
        } else {
            lines.push(Messages.missing(current));
        }
        if (!HubPresence.isShown(user) || HubPresence.isWithheld(user)) {
            lines.push(Messages.notShown);
        } else if (current) {
            lines.push(Messages.confirm);
        }
        lines.push('', this.choices.length > 0 ? Messages.pick : Messages.empty);
        return lines.join('\r\n');
    }

    showStatus(extra) {
        const view = this.getView('menu', MciViewIds.menu.status);
        if (view) {
            view.setText(
                extra ? `${extra}\r\n\r\n${this.statusText()}` : this.statusText()
            );
        }
    }

    //  "none", or one to see drawn and then choose
    pick(formData, cb) {
        if (!this.isEnabled()) {
            this.showStatus();
            return cb(null);
        }
        const index = _.get(formData, 'value.portrait', 0);
        if (0 === index) {
            return this.setPortrait(null, null, cb);
        }
        const choice = this.choices[index - 1];
        if (!choice) {
            return cb(null);
        }
        this.picked = choice;
        this.removeViewController('menu');
        return this.draw(choice, () => {
            this.pausePrompt({ row: this.client.term.termHeight }, () =>
                this.showChoose(cb)
            );
        });
    }

    //  The portrait as the member's terminal draws it; a PNG by its name
    draw(choice, cb) {
        if ('ansi' !== choice.form) {
            this.client.term.rawWrite(ansi.resetScreen());
            this.client.term.write(`${Messages.image(choice.name)}\r\n`);
            return cb(null);
        }
        fs.readFile(choice.path, (err, body) => {
            if (err) {
                this.client.term.rawWrite(ansi.resetScreen());
                this.client.term.write(`${Messages.failed}\r\n`);
                return cb(null);
            }
            return this.displayAsset(body, { clearScreen: true }, () => cb(null));
        });
    }

    showChoose(cb) {
        this.displayArtAndPrepViewController(
            'choose',
            FormIds.choose,
            { clearScreen: true },
            err => {
                if (err) {
                    return cb(err);
                }
                const name = this.getView('choose', MciViewIds.choose.name);
                if (name && this.picked) {
                    name.setText(this.label(this.picked));
                }
                return cb(null);
            }
        );
    }

    //  "always", "while here" or "cancel"
    choose(formData, cb) {
        const answer = _.get(formData, 'value.answer', 2);
        if (!this.picked || ![0, 1].includes(answer)) {
            return this.showMenu(null, cb);
        }
        const available =
            1 === answer ? Portraits.Available.onLeaf : Portraits.Available.always;
        return this.setPortrait(this.picked.name, available, cb);
    }

    setPortrait(name, available, cb) {
        Portraits.setPortrait(this.client.user, name, available, err => {
            if (err) {
                this.client.log.warn(
                    { error: err.message },
                    'Hub portrait setting failed'
                );
                return this.showMenu(Messages.failed, cb);
            }
            this.client.log.info({ portrait: name, available }, 'Hub portrait changed');
            return this.showMenu(null, cb);
        });
    }
};
