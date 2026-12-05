import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { stationDisplayName, resolveStationGIcon } from '../radioUtils.js';

const STATION_LABEL_MAX_WIDTH = '18em';

function _stationIcon(station) {
    return resolveStationGIcon(station.favicon, { allowRemote: true }) || 'audio-x-generic-symbolic';
}

function _styleLabel(item) {
    if (!item?.label)
        return;
    item.label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    item.label.set_style(`max-width: ${STATION_LABEL_MAX_WIDTH};`);
}

export function createStationMenuItem(station, playStationCallback, isNowPlaying = false, indented = false) {
    const item = new PopupMenu.PopupImageMenuItem(
        stationDisplayName(station),
        _stationIcon(station)
    );
    _styleLabel(item);

    if (indented)
        item.add_style_class_name('yetanotherradio-folder-child');

    item.connect('activate', () => {
        playStationCallback(station);
    });

    if (isNowPlaying) {
        // Match previous behavior: dim the label (PopupImageMenuItem ignores item opacity CSS alone)
        item.add_style_class_name('yetanotherradio-current-station');
        if (item.label)
            item.label.opacity = 140;
        if (item._icon)
            item._icon.opacity = 140;
        else if (item.icon)
            item.icon.opacity = 140;
    }

    return item;
}

/**
 * Flat folder row (no PopupSubMenu box). Click toggles expanded children
 * rendered as sibling items by the caller.
 */
export function createFolderMenuItem(folder, expanded, stationCount, toggleCallback) {
    const label = stationCount > 0
        ? `${folder.name || _('Folder')} (${stationCount})`
        : (folder.name || _('Folder'));

    const item = new PopupMenu.PopupImageMenuItem(label, 'folder-symbolic');
    _styleLabel(item);
    item.add_style_class_name('yetanotherradio-folder-row');

    const arrow = new St.Icon({
        icon_name: expanded ? 'pan-down-symbolic' : 'pan-end-symbolic',
        style_class: 'popup-menu-icon',
        x_align: Clutter.ActorAlign.END,
        x_expand: true,
        opacity: 180,
    });
    item.add_child(arrow);

    item.connect('activate', () => {
        toggleCallback(folder);
    });

    return item;
}
