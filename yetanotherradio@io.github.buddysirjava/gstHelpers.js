import Gst from 'gi://Gst';

export function initGst() {
    if (!Gst.is_initialized())
        Gst.init(null);
}

export function volumeFromSettings(settings) {
    return (settings?.get_int('volume') ?? 100) / 100;
}

export class SimpleGstPlayer {
    constructor(settings, gettext = s => s) {
        this._settings = settings;
        this._ = gettext;
        this._player = null;
        this._busHandlerId = null;
        this._currentUuid = null;
        this._onStateChange = null;
        this._onError = null;
    }

    play(station, onStateChange, onError) {
        const uuid = station.stationuuid || station.uuid;
        const uri = station.url_resolved || station.url;

        if (this._currentUuid === uuid) {
            this.stop();
            return;
        }

        this.stop();

        if (!uri) {
            onError?.(this._('No valid stream URL found for this station.'));
            return;
        }

        initGst();

        this._currentUuid = uuid;
        this._onStateChange = onStateChange;
        this._onError = onError;

        if (!this._player) {
            this._player = Gst.ElementFactory.make('playbin', 'station-preview-player');
            if (!this._player) {
                this.stop();
                onError?.(this._('GStreamer playbin plugin missing.'));
                return;
            }
            const bus = this._player.get_bus();
            bus.add_signal_watch();
            this._busHandlerId = bus.connect('message', (_bus, message) => {
                if (message.type === Gst.MessageType.ERROR) {
                    const [err] = message.parse_error();
                    console.debug('Preview player error:', err.message);
                    const cb = this._onError;
                    this.stop();
                    cb?.(this._('Could not play station preview: %s').format(err.message));
                } else if (message.type === Gst.MessageType.EOS) {
                    this.stop();
                }
            });
        }

        this._player.set_property('volume', volumeFromSettings(this._settings));
        this._player.set_property('uri', uri);
        this._player.set_state(Gst.State.PLAYING);

        this._onStateChange?.(true);
    }

    stop() {
        if (this._player) {
            this._player.set_state(Gst.State.NULL);
        }
        if (this._onStateChange) {
            this._onStateChange(false);
            this._onStateChange = null;
        }
        this._onError = null;
        this._currentUuid = null;
    }

    destroy() {
        this.stop();
        if (this._player) {
            if (this._busHandlerId) {
                const bus = this._player.get_bus();
                bus.disconnect(this._busHandlerId);
                this._busHandlerId = null;
            }
            this._player = null;
        }
    }

    get currentUuid() {
        return this._currentUuid;
    }
}
