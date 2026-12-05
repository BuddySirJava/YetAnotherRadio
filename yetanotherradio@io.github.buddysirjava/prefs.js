import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    loadStations,
    saveStations,
    stationDisplayName,
    RadioBrowserClient,
    initTranslations,
    validateUrl,
    validateLogoUrl,
    createStationFromRadioBrowser,
    createManualStation,
    createFolder,
    isFolder,
    isStation,
    getStationsInFolder,
    reorderLibraryItems,
    resolveStationGIcon,
    resolveFaviconForSave,
    forEachLibraryItem,
    truncateString,
    deleteRecordingSession,
    getRecordingSessionPath,
    getRecordingsDir,
    getCustomRecordingsDir,
    connectRecordingsDirChanged,
    loadRecordingSessions,
    formatDuration,
    formatRecordingDate,
    sanitizeRecordingFilename,
} from './radioUtils.js';
import { SimpleGstPlayer } from './gstHelpers.js';

initTranslations(_);

function applyStationLogo(image, favicon) {
    const gicon = resolveStationGIcon(favicon);
    if (!gicon) {
        image.gicon = null;
        image.icon_name = 'audio-x-generic-symbolic';
        return;
    }

    image.set_from_gicon(gicon);
}

function chooseStationLogoFile(parent, onChosen) {
    const fileChooser = new Gtk.FileChooserNative({
        title: _('Choose Station Logo'),
        action: Gtk.FileChooserAction.OPEN,
        accept_label: _('Select'),
    });

    const filter = new Gtk.FileFilter();
    filter.set_name(_('Images'));
    filter.add_mime_type('image/png');
    filter.add_mime_type('image/jpeg');
    filter.add_mime_type('image/webp');
    filter.add_mime_type('image/gif');
    filter.add_mime_type('image/svg+xml');
    filter.add_mime_type('image/x-icon');
    filter.add_mime_type('image/vnd.microsoft.icon');
    fileChooser.add_filter(filter);

    if (parent && parent instanceof Gtk.Window)
        fileChooser.set_transient_for(parent);

    fileChooser.connect('response', (_dialog, response) => {
        if (response === Gtk.ResponseType.ACCEPT) {
            const file = fileChooser.get_file();
            const path = file?.get_path();
            if (path)
                onChosen(path);
        }
    });

    fileChooser.show();
}

function showPrefsToast(window, title, timeout = 3) {
    const target = window || null;
    if (target?.add_toast) {
        target.add_toast(new Adw.Toast({ title, timeout }));
    }
}

function confirmRemoveStation(parent, displayName, onConfirm) {
    const dialog = new Adw.MessageDialog({
        heading: _('Remove Station?'),
        body: _('Are you sure you want to remove "%s"?').format(GLib.markup_escape_text(displayName, -1)),
        close_response: 'cancel',
        modal: true,
    });

    dialog.add_response('cancel', _('Cancel'));
    dialog.add_response('remove', _('Remove'));
    dialog.set_response_appearance('remove', Adw.ResponseAppearance.DESTRUCTIVE);

    dialog.connect('response', (_dialog, response) => {
        if (response === 'remove')
            onConfirm?.();
    });

    if (parent && parent instanceof Gtk.Window)
        dialog.set_transient_for(parent);
    dialog.present();
}

function suggestedSessionBasename(session) {
    const stationPart = sanitizeRecordingFilename(session.stationName);
    const datePart = session.startedAt
        ? GLib.DateTime.new_from_unix_local(Math.floor(session.startedAt / 1000)).format('%Y-%m-%d %H-%M')
        : '';
    return datePart ? `${stationPart} - ${datePart}` : stationPart;
}

function exportRecordingFile({ parent, sourcePath, suggestedName, onSuccess, onError }) {
    const fileChooser = new Gtk.FileChooserNative({
        title: _('Save track'),
        action: Gtk.FileChooserAction.SAVE,
        accept_label: _('Save'),
    });
    fileChooser.set_current_name(suggestedName);

    fileChooser.connect('response', (_dialog, response) => {
        if (response !== Gtk.ResponseType.ACCEPT)
            return;

        const destFile = fileChooser.get_file();
        if (!destFile)
            return;

        try {
            Gio.File.new_for_path(sourcePath).copy(
                destFile,
                Gio.FileCopyFlags.OVERWRITE,
                null,
                null
            );
            onSuccess?.();
        } catch (error) {
            onError?.(error);
        }
    });

    if (parent && parent instanceof Gtk.Window)
        fileChooser.set_transient_for(parent);

    fileChooser.show();
}

const SavedStationsPage = GObject.registerClass(
    class SavedStationsPage extends Adw.PreferencesPage {
        _init(stations, refreshCallback) {
            super._init({
                title: _('Saved Stations'),
                icon_name: 'view-list-symbolic',
            });

            this._stations = stations;
            this._refreshCallback = refreshCallback;

            this._savedGroup = new Adw.PreferencesGroup({
                title: _('Saved stations'),
                description: _('These stations appear in the panel indicator menu. Drag stations onto a folder to organize them.'),
            });
            this.add(this._savedGroup);

            const newFolderButton = new Gtk.Button({
                label: _('New Folder'),
                valign: Gtk.Align.CENTER,
            });
            newFolderButton.connect('clicked', () => this._addFolder());
            this._savedGroup.set_header_suffix(newFolderButton);

            this._stationsList = new Gtk.ListBox({
                selection_mode: Gtk.SelectionMode.NONE,
                css_classes: ['boxed-list'],
            });
            this._savedGroup.add(this._stationsList);

            this._refreshSavedGroup();
        }

        setStations(stations) {
            this._stations = stations;
            this._refreshSavedGroup();
        }

        _persistAndRefresh() {
            this._stations = saveStations(this._stations);
            this._refreshSavedGroup();
            if (this._refreshCallback)
                this._refreshCallback(this._stations);
        }

        _addFolder() {
            const folder = createFolder(_('New Folder'));
            this._stations.push(folder);
            this._persistAndRefresh();
            this._editFolder(folder);
        }

        _refreshSavedGroup() {
            let child = this._stationsList.get_first_child();
            while (child) {
                const next = child.get_next_sibling();
                this._stationsList.remove(child);
                child = next;
            }

            if (!this._stations.length) {
                const row = new Adw.ActionRow({
                    title: _('No stations saved yet.'),
                    subtitle: _('Use the Add Stations tab to add some, or create a folder.'),
                });
                row.set_sensitive(false);
                this._stationsList.append(row);
                return;
            }

            forEachLibraryItem(this._stations, {
                onFolder: folder => this._stationsList.append(this._createFolderRow(folder)),
                onStation: (station, { indented }) =>
                    this._stationsList.append(this._createStationRow(station, indented)),
            });
        }

        _attachDragAndDrop(row, item) {
            const dragSource = new Gtk.DragSource({ actions: Gdk.DragAction.MOVE });
            dragSource.connect('prepare', () => {
                const value = new GObject.Value();
                value.init(GObject.TYPE_STRING);
                value.set_string(item.uuid);
                return Gdk.ContentProvider.new_for_value(value);
            });
            dragSource.connect('drag-begin', () => {
                row.set_opacity(0.5);
            });
            dragSource.connect('drag-end', () => {
                row.set_opacity(1.0);
            });
            row.add_controller(dragSource);

            const dropTarget = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.MOVE);
            dropTarget.connect('drop', (_target, value) => this._onDrop(value, item.uuid));
            row.add_controller(dropTarget);
        }

        _createFolderRow(folder) {
            const childCount = getStationsInFolder(this._stations, folder.uuid).length;
            const row = new Adw.ActionRow({
                title: GLib.markup_escape_text(truncateString(folder.name || _('New Folder')), -1),
                subtitle: _('%d station(s)').format(childCount),
            });

            const dragHandle = new Gtk.Image({
                icon_name: 'list-drag-handle-symbolic',
                css_classes: ['dim-label'],
            });
            row.add_prefix(dragHandle);

            const folderIcon = new Gtk.Image({
                icon_name: 'folder-symbolic',
                pixel_size: 28,
            });
            row.add_prefix(folderIcon);

            this._attachDragAndDrop(row, folder);

            const buttonBox = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 6,
            });

            const editButton = new Gtk.Button({
                icon_name: 'document-edit-symbolic',
                tooltip_text: _('Rename'),
                has_frame: false,
            });
            editButton.connect('clicked', () => this._editFolder(folder));
            buttonBox.append(editButton);

            const removeButton = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: _('Remove Folder'),
                has_frame: false,
            });
            removeButton.connect('clicked', () => this._removeFolder(folder.uuid));
            buttonBox.append(removeButton);

            row.add_suffix(buttonBox);
            row.set_activatable(false);
            return row;
        }

        _createStationRow(station, indented) {
            const displayName = stationDisplayName(station);
            const row = new Adw.ActionRow({
                title: GLib.markup_escape_text(truncateString(displayName), -1),
                subtitle: GLib.markup_escape_text(truncateString(station.url || ''), -1),
            });
            if (indented)
                row.set_margin_start(28);

            const dragHandle = new Gtk.Image({
                icon_name: 'list-drag-handle-symbolic',
                css_classes: ['dim-label'],
            });
            row.add_prefix(dragHandle);

            const logoImage = new Gtk.Image({
                icon_name: 'audio-x-generic-symbolic',
                pixel_size: 28,
            });
            applyStationLogo(logoImage, station.favicon);
            row.add_prefix(logoImage);

            this._attachDragAndDrop(row, station);

            const buttonBox = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 6,
            });

            const editButton = new Gtk.Button({
                icon_name: 'document-edit-symbolic',
                tooltip_text: _('Edit'),
                has_frame: false,
            });
            editButton.connect('clicked', () => this._editStation(station));
            buttonBox.append(editButton);

            const favoriteButton = new Gtk.Button({
                icon_name: station.favorite ? 'starred-symbolic' : 'non-starred-symbolic',
                tooltip_text: station.favorite ? _('Remove from favorites') : _('Add to favorites'),
                has_frame: false,
            });
            favoriteButton.connect('clicked', () => this._toggleFavorite(station.uuid));
            buttonBox.append(favoriteButton);

            const removeButton = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: _('Remove'),
                has_frame: false,
            });
            removeButton.connect('clicked', () => this._removeStation(station.uuid));
            buttonBox.append(removeButton);

            row.add_suffix(buttonBox);
            row.set_activatable(false);
            return row;
        }

        _onDrop(sourceUuid, targetUuid) {
            if (!reorderLibraryItems(this._stations, sourceUuid, targetUuid))
                return false;

            this._persistAndRefresh();
            return true;
        }

        _editFolder(folder) {
            const dialog = new Adw.MessageDialog({
                heading: _('Rename Folder'),
                body: _('Enter a name for this folder'),
                close_response: 'cancel',
                modal: true,
            });

            const nameEntry = new Gtk.Entry({
                text: folder.name || '',
                placeholder_text: _('Folder name'),
            });
            dialog.set_extra_child(nameEntry);

            dialog.add_response('cancel', _('Cancel'));
            dialog.add_response('save', _('Save'));
            dialog.set_response_appearance('save', Adw.ResponseAppearance.SUGGESTED);

            dialog.connect('response', (_dialog, response) => {
                if (response !== 'save')
                    return;
                const newName = nameEntry.text?.trim();
                if (!newName)
                    return;
                folder.name = newName;
                this._persistAndRefresh();
            });

            const window = this.get_root();
            if (window && window instanceof Gtk.Window)
                dialog.set_transient_for(window);
            dialog.present();
        }

        _removeFolder(uuid) {
            const folder = this._stations.find(s => s.uuid === uuid);
            if (!folder || !isFolder(folder))
                return;

            const dialog = new Adw.MessageDialog({
                heading: _('Remove Folder?'),
                body: _('Remove "%s"? Stations inside will be moved back to the top level.').format(
                    GLib.markup_escape_text(folder.name || _('New Folder'), -1)
                ),
                close_response: 'cancel',
                modal: true,
            });

            dialog.add_response('cancel', _('Cancel'));
            dialog.add_response('remove', _('Remove'));
            dialog.set_response_appearance('remove', Adw.ResponseAppearance.DESTRUCTIVE);

            dialog.connect('response', (_dialog, response) => {
                if (response !== 'remove')
                    return;
                this._stations.forEach(item => {
                    if (isStation(item) && item.folderId === uuid)
                        item.folderId = '';
                });
                this._stations = this._stations.filter(s => s.uuid !== uuid);
                this._persistAndRefresh();
            });

            const window = this.get_root();
            if (window && window instanceof Gtk.Window)
                dialog.set_transient_for(window);
            dialog.present();
        }

        _removeStation(uuid) {
            const station = this._stations.find(s => s.uuid === uuid);
            if (!station || !isStation(station))
                return;

            const window = this.get_root();
            confirmRemoveStation(
                window instanceof Gtk.Window ? window : null,
                stationDisplayName(station),
                () => {
                    this._stations = this._stations.filter(s => s.uuid !== uuid);
                    this._persistAndRefresh();
                }
            );
        }

        _editStation(station) {
            const dialog = new Adw.MessageDialog({
                heading: _('Edit Station'),
                body: _('Edit station details'),
                close_response: 'cancel',
                modal: true,
            });

            const nameEntry = new Gtk.Entry({
                text: station.name || '',
                placeholder_text: _('Station name'),
            });

            const urlEntry = new Gtk.Entry({
                text: station.url || '',
                placeholder_text: _('Stream URL'),
            });

            let pendingLogoPath = null;
            let clearLogoOnSave = false;

            const logoPreview = new Gtk.Image({
                pixel_size: 64,
                icon_name: 'audio-x-generic-symbolic',
            });
            applyStationLogo(logoPreview, station.favicon);

            const logoUrlEntry = new Gtk.Entry({
                text: station.favicon || '',
                placeholder_text: _('Logo URL or leave empty'),
            });
            logoUrlEntry.connect('changed', () => {
                pendingLogoPath = null;
                clearLogoOnSave = false;
                applyStationLogo(logoPreview, logoUrlEntry.text?.trim());
            });

            const chooseLogoButton = new Gtk.Button({
                label: _('Choose Image…'),
            });
            const clearLogoButton = new Gtk.Button({
                label: _('Clear'),
            });

            chooseLogoButton.connect('clicked', () => {
                chooseStationLogoFile(dialog, path => {
                    pendingLogoPath = path;
                    clearLogoOnSave = false;
                    logoUrlEntry.text = path;
                    applyStationLogo(logoPreview, path);
                });
            });

            clearLogoButton.connect('clicked', () => {
                pendingLogoPath = null;
                clearLogoOnSave = true;
                logoUrlEntry.text = '';
                applyStationLogo(logoPreview, '');
            });

            const logoButtons = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 8,
                halign: Gtk.Align.CENTER,
            });
            logoButtons.append(chooseLogoButton);
            logoButtons.append(clearLogoButton);

            const logoBox = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 8,
                halign: Gtk.Align.CENTER,
            });
            logoBox.append(logoPreview);
            logoBox.append(logoButtons);

            const box = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 12,
                margin_top: 20,
                margin_bottom: 20,
            });
            box.append(logoBox);
            box.append(nameEntry);
            box.append(urlEntry);
            box.append(logoUrlEntry);

            dialog.set_extra_child(box);

            dialog.add_response('cancel', _('Cancel'));
            dialog.add_response('save', _('Save'));
            dialog.set_response_appearance('save', Adw.ResponseAppearance.SUGGESTED);

            dialog.connect('response', (dialog, response) => {
                if (response === 'save') {
                    const newName = nameEntry.text?.trim();
                    const newUrl = urlEntry.text?.trim();
                    const newLogo = logoUrlEntry.text?.trim() || '';

                    if (!newName) {
                        return;
                    }

                    if (!newUrl) {
                        return;
                    }

                    if (!validateUrl(newUrl)) {
                        return;
                    }

                    if (!pendingLogoPath && newLogo && !validateLogoUrl(newLogo)) {
                        return;
                    }

                    station.name = newName;
                    station.url = newUrl;
                    station.favicon = resolveFaviconForSave({
                        uuid: station.uuid,
                        pendingPath: pendingLogoPath,
                        urlText: newLogo,
                        clearFlag: clearLogoOnSave,
                    });
                    this._stations = saveStations(this._stations);
                    this._refreshSavedGroup();
                    if (this._refreshCallback) {
                        this._refreshCallback(this._stations);
                    }
                }
            });

            const window = this.get_root();
            if (window && window instanceof Gtk.Window) {
                dialog.set_transient_for(window);
            }
            dialog.present();
        }

        _toggleFavorite(uuid) {
            const station = this._stations.find(s => s.uuid === uuid);
            if (station) {
                station.favorite = !station.favorite;
                this._stations = saveStations(this._stations);
                this._refreshSavedGroup();
                if (this._refreshCallback) {
                    this._refreshCallback(this._stations);
                }
            }
        }

    });

const AddStationsPage = GObject.registerClass(
    class AddStationsPage extends Adw.PreferencesPage {
        _init(stations, refreshCallback, settings, window = null) {
            super._init({
                title: _('Add Stations'),
                icon_name: 'list-add-symbolic',
            });

            this._client = new RadioBrowserClient(settings);
            this._settings = settings;
            this._stations = stations;
            this._refreshCallback = refreshCallback;
            this._window = window;
            this._previewPlayer = new SimpleGstPlayer(settings, _);
            this._activePreviewButton = null;
            this._searching = false;
            this._searchDebounceTimer = null;
            this._idleSourceId = null;

            this._searchGroup = new Adw.PreferencesGroup({
                title: _('Search stations'),
                description: _('Search the Radio Browser network and save stations.'),
            });
            this.add(this._searchGroup);

            this._searchRow = new Adw.EntryRow({
                title: _('Search query'),
            });

            this._searchRow.connect('entry-activated', () => {
                this._cancelSearchDebounce();
                this._performSearch();
            });

            this._idleSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                const entry = this._searchRow.get_editable();
                if (entry && entry instanceof Gtk.Entry) {
                    entry.connect('activate', () => {
                        this._cancelSearchDebounce();
                        this._performSearch();
                    });
                    entry.connect('changed', () => {
                        this._scheduleSearchDebounce();
                    });
                }
                this._idleSourceId = null;
                return false;
            });

            this._searchButton = new Gtk.Button({
                icon_name: 'system-search-symbolic',
                tooltip_text: _('Search'),
                has_frame: false,
            });
            this._searchButton.connect('clicked', () => this._performSearch());
            this._searchRow.add_suffix(this._searchButton);

            this._loadingSpinner = new Gtk.Spinner();
            this._loadingSpinner.set_size_request(16, 16);
            this._loadingSpinner.set_visible(false);
            this._searchRow.add_suffix(this._loadingSpinner);

            this._searchGroup.add(this._searchRow);

            this._resultsGroup = new Adw.PreferencesGroup({
                title: _('Search results'),
            });
            this._resultsGroup.set_visible(false);
            this.add(this._resultsGroup);
            this._resultRows = [];
            this._resultRowMap = new Map();
            this._newlyAddedStations = new Set();

            this._manualGroup = new Adw.PreferencesGroup({
                title: _('Add station manually'),
                description: _('Enter a station name and URL to add it directly. You can also set a custom logo.'),
            });
            this._manualGroup.set_margin_top(24);
            this.add(this._manualGroup);

            this._manualNameRow = new Adw.EntryRow({
                title: _('Station name'),
            });
            this._manualGroup.add(this._manualNameRow);

            this._manualUrlRow = new Adw.EntryRow({
                title: _('Stream URL'),
            });
            this._manualGroup.add(this._manualUrlRow);

            this._manualLogoPath = null;
            this._manualLogoPreview = new Gtk.Image({
                icon_name: 'audio-x-generic-symbolic',
                pixel_size: 32,
            });

            this._manualLogoRow = new Adw.EntryRow({
                title: _('Logo URL (optional)'),
            });
            this._manualLogoRow.connect('changed', () => {
                this._manualLogoPath = null;
                applyStationLogo(this._manualLogoPreview, this._manualLogoRow.text?.trim());
            });
            this._manualLogoRow.add_prefix(this._manualLogoPreview);

            const chooseManualLogoButton = new Gtk.Button({
                icon_name: 'document-open-symbolic',
                tooltip_text: _('Choose Image…'),
                valign: Gtk.Align.CENTER,
                has_frame: false,
            });
            chooseManualLogoButton.connect('clicked', () => {
                const window = this.get_root();
                chooseStationLogoFile(window instanceof Gtk.Window ? window : null, path => {
                    this._manualLogoPath = path;
                    this._manualLogoRow.text = path;
                    applyStationLogo(this._manualLogoPreview, path);
                });
            });
            this._manualLogoRow.add_suffix(chooseManualLogoButton);
            this._manualGroup.add(this._manualLogoRow);

            this._manualAddButton = new Gtk.Button({
                label: _('Add Station'),
                css_classes: ['suggested-action'],
            });
            this._manualAddButton.connect('clicked', () => this._saveManualStation());

            const buttonBox = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                margin_top: 12,
                margin_bottom: 0,
            });
            buttonBox.append(this._manualAddButton);
            this._manualGroup.add(buttonBox);
        }

        setStations(stations) {
            this._stations = stations;
            this._refreshResultsState();
        }

        destroy() {
            this._cancelSearchDebounce();
            if (this._idleSourceId) {
                GLib.source_remove(this._idleSourceId);
                this._idleSourceId = null;
            }
            if (this._client) {
                this._client.destroy();
                this._client = null;
            }
            if (this._previewPlayer) {
                this._previewPlayer.destroy();
                this._previewPlayer = null;
            }
            this._activePreviewButton = null;
        }

        _cancelSearchDebounce() {
            if (this._searchDebounceTimer) {
                GLib.source_remove(this._searchDebounceTimer);
                this._searchDebounceTimer = null;
            }
        }

        _scheduleSearchDebounce() {
            this._cancelSearchDebounce();
            this._searchDebounceTimer = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                500,
                () => {
                    const query = this._searchRow.text?.trim();
                    if (query) {
                        this._performSearch();
                    }
                    this._searchDebounceTimer = null;
                    return false;
                }
            );
        }

        async _performSearch() {
            if (this._searching)
                return;

            const query = this._searchRow.text?.trim();
            if (!query) {
                return;
            }

            this._searching = true;
            this._searchButton.sensitive = false;
            this._loadingSpinner.start();
            this._loadingSpinner.set_visible(true);
            this._clearResultRows();
            this._resultsGroup.set_visible(true);

            try {
                const stations = await this._client.searchStations(query);
                if (!stations.length) {
                    return;
                }

                this._populateResults(stations);
            } catch (error) {
                logError(error, 'Radio search failed');
            } finally {
                this._searching = false;
                this._searchButton.sensitive = true;
                this._loadingSpinner.stop();
                this._loadingSpinner.set_visible(false);
            }
        }

        _showToast(title, timeout = 3) {
            showPrefsToast(this._window || this.get_root(), title, timeout);
        }

        _togglePreview(station, previewButton) {
            const uuid = station.stationuuid || station.uuid;
            if (this._previewPlayer.currentUuid === uuid) {
                this._previewPlayer.stop();
                return;
            }

            if (this._activePreviewButton && this._activePreviewButton !== previewButton) {
                this._activePreviewButton.set_icon_name('media-playback-start-symbolic');
                this._activePreviewButton.set_tooltip_text(_('Preview station'));
            }

            this._activePreviewButton = previewButton;

            this._previewPlayer.play(
                station,
                (isPlaying) => {
                    if (isPlaying) {
                        previewButton.set_icon_name('media-playback-stop-symbolic');
                        previewButton.set_tooltip_text(_('Stop preview'));
                    } else {
                        previewButton.set_icon_name('media-playback-start-symbolic');
                        previewButton.set_tooltip_text(_('Preview station'));
                        if (this._activePreviewButton === previewButton)
                            this._activePreviewButton = null;
                    }
                },
                (errorMessage) => {
                    previewButton.set_icon_name('media-playback-start-symbolic');
                    previewButton.set_tooltip_text(_('Preview station'));
                    if (this._activePreviewButton === previewButton)
                        this._activePreviewButton = null;
                    if (errorMessage)
                        this._showToast(errorMessage);
                }
            );
        }

        _populateResults(stations) {
            this._clearResultRows();

            const searchLimit = this._settings?.get_int('search-result-limit') ?? 25;
            stations.slice(0, searchLimit).forEach(station => {
                const isAlreadySaved = this._stations.some(saved => saved.uuid === station.stationuuid);

                const row = new Adw.ActionRow({
                    title: GLib.markup_escape_text(stationDisplayName(station), -1),
                    subtitle: GLib.markup_escape_text(station.url_resolved || station.url || station.homepage || '', -1),
                    activatable: !isAlreadySaved,
                });

                const isCurrentPreview = this._previewPlayer?.currentUuid === station.stationuuid;
                const previewButton = new Gtk.Button({
                    icon_name: isCurrentPreview ? 'media-playback-stop-symbolic' : 'media-playback-start-symbolic',
                    tooltip_text: isCurrentPreview ? _('Stop preview') : _('Preview station'),
                    has_frame: false,
                });
                if (isCurrentPreview)
                    this._activePreviewButton = previewButton;

                previewButton.connect('clicked', () => this._togglePreview(station, previewButton));

                const saveButton = new Gtk.Button({
                    icon_name: isAlreadySaved ? 'user-trash-symbolic' : 'list-add-symbolic',
                    tooltip_text: isAlreadySaved ? _('Remove from saved stations') : _('Add to saved stations'),
                    has_frame: false,
                });

                let buttonHandlerId;
                let rowHandlerId = null;

                if (isAlreadySaved) {
                    buttonHandlerId = saveButton.connect('clicked', () => this._removeStationFromResult(station));
                } else {
                    buttonHandlerId = saveButton.connect('clicked', () => this._saveStationFromResult(station));
                    rowHandlerId = row.connect('activated', () => this._saveStationFromResult(station));
                }

                row.add_suffix(previewButton);
                row.add_suffix(saveButton);
                row.set_sensitive(true);
                row.set_activatable(!isAlreadySaved);
                saveButton.set_sensitive(true);

                this._resultRowMap.set(station.stationuuid, {
                    row,
                    button: saveButton,
                    previewButton,
                    station,
                    buttonHandlerId,
                    rowHandlerId
                });

                this._resultsGroup.add(row);
                this._resultRows.push(row);
            });

            if (!this._resultRows.length) {
                const emptyRow = new Adw.ActionRow({
                    title: _('No stations found.'),
                });
                emptyRow.set_sensitive(false);
                this._resultsGroup.add(emptyRow);
                this._resultRows.push(emptyRow);
            }
        }

        _clearResultRows() {
            if (this._previewPlayer)
                this._previewPlayer.stop();
            this._activePreviewButton = null;
            this._resultRows.forEach(row => this._resultsGroup.remove(row));
            this._resultRows = [];
            this._resultRowMap.clear();
            this._newlyAddedStations.clear();
        }

        _saveStationFromResult(station) {
            const entry = createStationFromRadioBrowser(station);

            if (!entry.url) {
                return;
            }

            if (this._stations.some(saved => saved.uuid === entry.uuid)) {
                return;
            }

            this._stations.push(entry);
            this._stations = saveStations(this._stations);
            this._newlyAddedStations.add(entry.uuid);

            const rowData = this._resultRowMap.get(station.stationuuid);
            if (rowData) {
                const { row, button, rowHandlerId } = rowData;

                if (rowData.buttonHandlerId) {
                    button.disconnect(rowData.buttonHandlerId);
                }
                if (rowHandlerId) {
                    row.disconnect(rowHandlerId);
                    rowData.rowHandlerId = null;
                }

                button.set_icon_name('user-trash-symbolic');
                button.set_tooltip_text(_('Remove from saved stations'));
                rowData.buttonHandlerId = button.connect('clicked', () => this._removeStationFromResult(station));

                row.set_activatable(false);
                row.set_sensitive(true);
            }

            if (this._refreshCallback) {
                this._refreshCallback(this._stations);
            }
        }

        _removeStationFromResult(station) {
            const stationUuid = station.stationuuid || station.uuid;
            const savedStation = this._stations.find(saved => saved.uuid === stationUuid);

            if (!savedStation) {
                return;
            }

            const isNewlyAdded = this._newlyAddedStations.has(stationUuid);

            if (!isNewlyAdded) {
                const window = this.get_root();
                confirmRemoveStation(
                    window instanceof Gtk.Window ? window : null,
                    stationDisplayName(savedStation),
                    () => this._performRemoval(stationUuid, savedStation, station)
                );
            } else {
                this._performRemoval(stationUuid, savedStation, station);
            }
        }

        _performRemoval(stationUuid, savedStation, station) {
            this._stations = this._stations.filter(s => s.uuid !== stationUuid);
            this._stations = saveStations(this._stations);
            this._newlyAddedStations.delete(stationUuid);

            const rowData = this._resultRowMap.get(stationUuid);
            if (rowData) {
                const { row, button, station: originalStation } = rowData;

                if (rowData.buttonHandlerId) {
                    button.disconnect(rowData.buttonHandlerId);
                }

                button.set_icon_name('list-add-symbolic');
                button.set_tooltip_text(_('Add to saved stations'));
                rowData.buttonHandlerId = button.connect('clicked', () => this._saveStationFromResult(originalStation));

                row.set_activatable(true);
                row.set_sensitive(true);

                if (!rowData.rowHandlerId) {
                    rowData.rowHandlerId = row.connect('activated', () => this._saveStationFromResult(originalStation));
                }
            }

            if (this._refreshCallback) {
                this._refreshCallback(this._stations);
            }
        }

        _refreshResultsState() {
            this._resultRowMap.forEach((rowData, stationUuid) => {
                const { row, button, station } = rowData;
                const isAlreadySaved = this._stations.some(saved => saved.uuid === stationUuid);

                if (rowData.buttonHandlerId) {
                    button.disconnect(rowData.buttonHandlerId);
                }
                if (rowData.rowHandlerId) {
                    row.disconnect(rowData.rowHandlerId);
                    rowData.rowHandlerId = null;
                }

                if (isAlreadySaved) {
                    button.set_icon_name('user-trash-symbolic');
                    button.set_tooltip_text(_('Remove from saved stations'));
                    rowData.buttonHandlerId = button.connect('clicked', () => this._removeStationFromResult(station));

                    row.set_activatable(false);
                    row.set_sensitive(true);
                } else {
                    button.set_icon_name('list-add-symbolic');
                    button.set_tooltip_text(_('Add to saved stations'));
                    rowData.buttonHandlerId = button.connect('clicked', () => this._saveStationFromResult(station));

                    row.set_activatable(true);
                    row.set_sensitive(true);

                    rowData.rowHandlerId = row.connect('activated', () => this._saveStationFromResult(station));
                }
            });
        }

        _saveManualStation() {
            const name = this._manualNameRow.text?.trim();
            const url = this._manualUrlRow.text?.trim();
            const logoInput = this._manualLogoRow.text?.trim() || '';

            if (!name) {
                return;
            }

            if (!url) {
                return;
            }

            if (!validateUrl(url)) {
                return;
            }

            if (logoInput && !this._manualLogoPath && !validateLogoUrl(logoInput)) {
                return;
            }

            const entry = createManualStation(name, url);

            if (this._stations.some(saved => saved.url === entry.url)) {
                return;
            }

            entry.favicon = resolveFaviconForSave({
                uuid: entry.uuid,
                pendingPath: this._manualLogoPath,
                urlText: logoInput,
            });

            this._stations.push(entry);
            this._stations = saveStations(this._stations);
            this._manualNameRow.text = '';
            this._manualUrlRow.text = '';
            this._manualLogoRow.text = '';
            this._manualLogoPath = null;
            applyStationLogo(this._manualLogoPreview, '');
            if (this._refreshCallback) {
                this._refreshCallback(this._stations);
            }
        }
    });

const RecordingsPage = GObject.registerClass(
    class RecordingsPage extends Adw.PreferencesPage {
        _init(settings, window) {
            super._init({
                title: _('Recordings'),
                icon_name: 'folder-music-symbolic',
            });

            this._settings = settings;
            this._window = window;
            this._sessions = [];
            this._contentRows = [];

            this._group = new Adw.PreferencesGroup({
                title: _('Recorded sessions'),
                description: _('You can access radio recordings from here. Expand each session to see their tracks.'),
            });
            this.add(this._group);

            connectRecordingsDirChanged(this._settings, () => {
                this.refresh();
            });

            const refreshIfVisible = () => {
                if (!this.get_visible())
                    return;

                this.refresh().catch(error => {
                    logError(error, 'Failed to refresh recordings page');
                });
            };

            this.connect('map', refreshIfVisible);
            this.connect('notify::visible', refreshIfVisible);
        }

        _showToast(title, timeout = 3) {
            showPrefsToast(this._window || this.get_root(), title, timeout);
        }

        _clearContentRows() {
            for (const row of this._contentRows) {
                this._group.remove(row);
            }
            this._contentRows = [];
        }

        async refresh() {
            try {
                this._sessions = await loadRecordingSessions(this._settings);
            } catch (error) {
                logError(error, 'Failed to load recording sessions');
                this._sessions = [];
            }

            this._clearContentRows();

            if (!this._sessions.length) {
                const row = new Adw.ActionRow({
                    title: _('No recordings yet.'),
                    subtitle: _('Use the record button in the panel menu while playing a station.'),
                });
                row.set_sensitive(false);
                this._group.add(row);
                this._contentRows.push(row);
                return;
            }

            this._sessions.forEach(session => this._appendSessionRow(session));
        }

        _sessionDuration(session) {
            if (!session.startedAt)
                return 0;

            const end = session.endedAt || Date.now();
            return Math.max(0, Math.floor((end - session.startedAt) / 1000));
        }

        _appendSessionRow(session) {
            const duration = this._sessionDuration(session);
            const trackCount = session.tracks?.length || 0;
            const subtitle = _('%s • %s • %d track(s)').format(
                formatRecordingDate(session.startedAt),
                formatDuration(duration),
                trackCount
            );

            const expander = new Adw.ExpanderRow({
                title: truncateString(session.stationName || _('Unknown station'), 48),
                subtitle,
            });

            const sessionButtonBox = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 6,
            });

            const hasTrackFiles = (session.tracks || []).some(track => {
                const sourcePath = getRecordingSessionPath(track.filename, this._settings, session);
                return GLib.file_test(sourcePath, GLib.FileTest.EXISTS);
            });

            const saveSessionButton = new Gtk.Button({
                icon_name: 'document-save-symbolic',
                tooltip_text: _('Save or export session'),
                has_frame: false,
                sensitive: hasTrackFiles,
            });
            saveSessionButton.connect('clicked', () => this._saveSession(session));
            sessionButtonBox.append(saveSessionButton);

            const deleteButton = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: _('Delete session'),
                has_frame: false,
            });
            deleteButton.connect('clicked', () => this._deleteSession(session));
            sessionButtonBox.append(deleteButton);

            expander.add_suffix(sessionButtonBox);

            (session.tracks || []).forEach(track => {
                const trackRow = new Adw.ActionRow({
                    title: truncateString(track.title || _('Unknown title'), 48),
                    subtitle: truncateString(track.artist || '', 48) +
                        (track.durationSeconds ? ` • ${formatDuration(track.durationSeconds)}` : ''),
                });
                trackRow.set_activatable(false);

                const sourcePath = getRecordingSessionPath(track.filename, this._settings, session);
                const sourceExists = GLib.file_test(sourcePath, GLib.FileTest.EXISTS);

                const saveButton = new Gtk.Button({
                    icon_name: 'document-save-symbolic',
                    tooltip_text: _('Save track'),
                    has_frame: false,
                    sensitive: sourceExists,
                });
                saveButton.connect('clicked', () => this._saveTrack(session, track));
                trackRow.add_suffix(saveButton);

                expander.add_row(trackRow);
            });

            this._group.add(expander);
            this._contentRows.push(expander);
        }

        _deleteSession(session) {
            const dialog = new Adw.MessageDialog({
                heading: _('Delete recording session?'),
                body: _('This will permanently delete all tracks in this session.'),
                close_response: 'cancel',
                modal: true,
            });

            dialog.add_response('cancel', _('Cancel'));
            dialog.add_response('delete', _('Delete'));
            dialog.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);

            dialog.connect('response', async (_dlg, response) => {
                if (response !== 'delete')
                    return;

                try {
                    await deleteRecordingSession(session.id, this._settings);
                    this._showToast(_('Recording session deleted'));
                    this.refresh();
                } catch (error) {
                    logError(error, 'Failed to delete recording session');
                    this._showToast(_('Failed to delete recording session'));
                }
            });

            const window = this.get_root();
            if (window && window instanceof Gtk.Window)
                dialog.set_transient_for(window);

            dialog.present();
        }

        _suggestedSessionFilename(session) {
            return `${suggestedSessionBasename(session)}.${session.format || 'mp3'}`;
        }

        _suggestedSessionFolderName(session) {
            return suggestedSessionBasename(session);
        }

        _saveSession(session) {
            const tracks = (session.tracks || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
            const trackFiles = tracks
                .map(track => ({
                    track,
                    sourcePath: getRecordingSessionPath(track.filename, this._settings, session),
                }))
                .filter(entry => GLib.file_test(entry.sourcePath, GLib.FileTest.EXISTS));

            if (!trackFiles.length) {
                this._showToast(_('No track files found for this session'));
                return;
            }

            const window = this.get_root();
            const parent = window instanceof Gtk.Window ? window : null;

            if (trackFiles.length === 1) {
                exportRecordingFile({
                    parent,
                    sourcePath: trackFiles[0].sourcePath,
                    suggestedName: this._suggestedSessionFilename(session),
                    onSuccess: () => this._showToast(_('Session saved successfully')),
                    onError: error => {
                        logError(error, 'Failed to save recording session');
                        this._showToast(_('Failed to save session'));
                    },
                });
                return;
            }

            const fileChooser = new Gtk.FileChooserNative({
                title: _('Export session tracks'),
                action: Gtk.FileChooserAction.SELECT_FOLDER,
                accept_label: _('Select'),
            });

            fileChooser.connect('response', (_dialog, response) => {
                if (response !== Gtk.ResponseType.ACCEPT)
                    return;

                const destFolder = fileChooser.get_file();
                if (!destFolder)
                    return;

                try {
                    const baseDir = destFolder.get_path();
                    const exportDir = GLib.build_filenamev([baseDir, this._suggestedSessionFolderName(session)]);
                    GLib.mkdir_with_parents(exportDir, 0o755);

                    for (const { track, sourcePath } of trackFiles) {
                        const destPath = GLib.build_filenamev([exportDir, track.filename]);
                        Gio.File.new_for_path(sourcePath).copy(
                            Gio.File.new_for_path(destPath),
                            Gio.FileCopyFlags.OVERWRITE,
                            null,
                            null
                        );
                    }
                    this._showToast(_('Session exported successfully'));
                } catch (error) {
                    logError(error, 'Failed to export recording session');
                    this._showToast(_('Failed to export session'));
                }
            });

            if (parent)
                fileChooser.set_transient_for(parent);

            fileChooser.show();
        }

        _saveTrack(session, track) {
            const sourcePath = getRecordingSessionPath(track.filename, this._settings, session);
            if (!GLib.file_test(sourcePath, GLib.FileTest.EXISTS)) {
                this._showToast(_('Track file is missing'));
                return;
            }

            const window = this.get_root();
            exportRecordingFile({
                parent: window instanceof Gtk.Window ? window : null,
                sourcePath,
                suggestedName: track.filename || `${track.title}.${session.format || 'mp3'}`,
                onSuccess: () => this._showToast(_('Track saved successfully')),
                onError: error => {
                    logError(error, 'Failed to save track');
                    this._showToast(_('Failed to save track'));
                },
            });
        }
    });

const GeneralSettingsPage = GObject.registerClass(
    class GeneralSettingsPage extends Adw.PreferencesPage {
        _init(settings, stations, refreshCallback, window) {
            super._init({
                title: _('General'),
                icon_name: 'preferences-system-symbolic',
            });

            this._settings = settings;
            this._stations = stations;
            this._refreshCallback = refreshCallback;
            this._window = window;

            const generalGroup = new Adw.PreferencesGroup({
                title: _('General Settings'),
                description: _('Configure general extension behavior.'),
            });
            this.add(generalGroup);

            const playingNotificationRow = new Adw.ActionRow({
                title: _('Show Playing Notification'),
                subtitle: _('Show an on-screen notification when starting playback'),
            });
            playingNotificationRow.set_activatable(false);

            const playingNotificationSwitch = new Gtk.Switch({
                active: this._settings.get_boolean('show-playing-notification'),
                valign: 3,
            });
            playingNotificationSwitch.connect('notify::active', (sw) => {
                this._settings.set_boolean('show-playing-notification', sw.active);
            });
            playingNotificationRow.add_suffix(playingNotificationSwitch);
            generalGroup.add(playingNotificationRow);

            const autoPlayRow = new Adw.ActionRow({
                title: _('Auto-play Last Station'),
                subtitle: _('Automatically play the last played station when extension is enabled'),
            });
            autoPlayRow.set_activatable(false);

            const autoPlaySwitch = new Gtk.Switch({
                active: this._settings.get_boolean('auto-play-last-station'),
                valign: 3,
            });
            autoPlaySwitch.connect('notify::active', (sw) => {
                this._settings.set_boolean('auto-play-last-station', sw.active);
            });
            autoPlayRow.add_suffix(autoPlaySwitch);
            generalGroup.add(autoPlayRow);

            const mprisRow = new Adw.ActionRow({
                title: _('MPRIS Integration'),
                subtitle: _('Expose the player over D-Bus so media keys and system controls work'),
            });
            mprisRow.set_activatable(false);

            const mprisSwitch = new Gtk.Switch({
                active: this._settings.get_boolean('enable-mpris'),
                valign: 3,
            });
            mprisSwitch.connect('notify::active', (sw) => {
                this._settings.set_boolean('enable-mpris', sw.active);
            });
            mprisRow.add_suffix(mprisSwitch);
            generalGroup.add(mprisRow);

            const recordingsGroup = new Adw.PreferencesGroup({
                title: _('Recordings'),
                description: _('Choose where audio tracks are saved. Session metadata is stored separately in the app data folder.'),
            });
            this.add(recordingsGroup);

            this._recordingsDirRow = new Adw.ActionRow({
                title: _('Recordings folder'),
            });
            this._recordingsDirRow.set_activatable(true);
            this._recordingsDirRow.connect('activated', () => this._chooseRecordingsFolder());
            this._updateRecordingsDirRowSubtitle();

            const recordingsDirButtonBox = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 6,
            });

            const chooseFolderButton = new Gtk.Button({
                icon_name: 'folder-symbolic',
                tooltip_text: _('Choose folder'),
                has_frame: false,
            });
            chooseFolderButton.connect('clicked', () => this._chooseRecordingsFolder());
            recordingsDirButtonBox.append(chooseFolderButton);

            const resetFolderButton = new Gtk.Button({
                icon_name: 'edit-clear-symbolic',
                tooltip_text: _('Use default folder'),
                has_frame: false,
            });
            resetFolderButton.connect('clicked', () => this._resetRecordingsFolder());
            recordingsDirButtonBox.append(resetFolderButton);

            this._recordingsDirRow.add_suffix(recordingsDirButtonBox);
            recordingsGroup.add(this._recordingsDirRow);

            connectRecordingsDirChanged(this._settings, () => {
                this._updateRecordingsDirRowSubtitle();
            });

            const importExportGroup = new Adw.PreferencesGroup({
                title: _('Import / Export'),
                description: _('Backup or restore your station list.'),
            });
            this.add(importExportGroup);

            this._exportRow = new Adw.ActionRow({
                title: _('Export Stations'),
                subtitle: _('Export your saved stations to a file'),
            });
            this._exportRow.set_activatable(true);
            this._exportRow.set_sensitive(true);
            this._exportRow.connect('activated', () => this._exportStations());

            const exportIcon = new Gtk.Image({
                icon_name: 'document-save-symbolic',
                icon_size: Gtk.IconSize.NORMAL,
            });
            this._exportRow.add_suffix(exportIcon);
            importExportGroup.add(this._exportRow);

            this._importRow = new Adw.ActionRow({
                title: _('Import Stations'),
                subtitle: _('Import stations from a backup file'),
            });
            this._importRow.set_activatable(true);
            this._importRow.set_sensitive(true);
            this._importRow.connect('activated', () => this._importStations());

            const importIcon = new Gtk.Image({
                icon_name: 'document-open-symbolic',
                icon_size: Gtk.IconSize.NORMAL,
            });
            this._importRow.add_suffix(importIcon);
            importExportGroup.add(this._importRow);
        }

        setStations(stations) {
            this._stations = stations;
        }

        _updateRecordingsDirRowSubtitle() {
            const path = getRecordingsDir(this._settings);
            const usesDefault = !getCustomRecordingsDir(this._settings);
            const subtitle = usesDefault
                ? _('Default: %s').format(path)
                : path;
            this._recordingsDirRow.set_subtitle(subtitle);
        }

        _chooseRecordingsFolder() {
            const fileChooser = new Gtk.FileChooserNative({
                title: _('Choose recordings folder'),
                action: Gtk.FileChooserAction.SELECT_FOLDER,
                accept_label: _('Select'),
            });

            const currentDir = getRecordingsDir(this._settings);
            if (currentDir && GLib.file_test(currentDir, GLib.FileTest.IS_DIR))
                fileChooser.set_file(Gio.File.new_for_path(currentDir));

            fileChooser.connect('response', (dialog, response) => {
                if (response !== Gtk.ResponseType.ACCEPT)
                    return;

                const file = fileChooser.get_file();
                if (!file)
                    return;

                const path = file.get_path();
                if (!path)
                    return;

                this._settings.set_string('recordings-directory', path);
                this._showToast(_('Recordings folder updated'));
            });

            const window = this.get_root();
            if (window && window instanceof Gtk.Window)
                fileChooser.set_transient_for(window);

            fileChooser.show();
        }

        _resetRecordingsFolder() {
            this._settings.set_string('recordings-directory', '');
            this._showToast(_('Using default recordings folder'));
        }

        _showToast(title, timeout = 3) {
            showPrefsToast(this._window || this.get_root(), title, timeout);
        }

        _exportStations() {
            const json = JSON.stringify(this._stations, null, 2);
            const jsonBytes = new TextEncoder().encode(json);
            const fileChooser = new Gtk.FileChooserNative({
                title: _('Export Stations'),
                action: Gtk.FileChooserAction.SAVE,
                accept_label: _('Save'),
            });

            fileChooser.set_current_name('radio-stations.json');
            fileChooser.connect('response', (dialog, response) => {
                if (response === Gtk.ResponseType.ACCEPT) {
                    const file = fileChooser.get_file();
                    if (file) {
                        try {
                            file.replace_contents(
                                jsonBytes,
                                null,
                                false,
                                Gio.FileCreateFlags.REPLACE_DESTINATION,
                                null
                            );
                            this._showToast(_('Stations exported successfully'));
                        } catch (error) {
                            logError(error, 'Export failed');
                            this._showToast(_('Failed to export stations'));
                        }
                    }
                }
            });

            const window = this.get_root();
            if (window && window instanceof Gtk.Window) {
                fileChooser.set_transient_for(window);
            }
            fileChooser.show();
        }

        _importStations() {
            const fileChooser = new Gtk.FileChooserNative({
                title: _('Import Stations'),
                action: Gtk.FileChooserAction.OPEN,
                accept_label: _('Import'),
            });

            fileChooser.connect('response', (dialog, response) => {
                if (response === Gtk.ResponseType.ACCEPT) {
                    const file = fileChooser.get_file();
                    if (file) {
                        try {
                            const [, contents] = file.load_contents(null);
                            const text = new TextDecoder().decode(contents);
                            const imported = JSON.parse(text);

                            if (!Array.isArray(imported)) {
                                this._showToast(_('Invalid file format'));
                                return;
                            }

                            const existingUuids = new Set(this._stations.map(s => s.uuid));
                            const newStations = imported.filter(s => !existingUuids.has(s.uuid));

                            if (newStations.length === 0) {
                                this._showToast(_('No new stations to import'));
                                return;
                            }

                            this._stations = [...this._stations, ...newStations];
                            this._stations = saveStations(this._stations);
                            this._showToast(_('Imported %d station(s)').format(newStations.length));
                            if (this._refreshCallback) {
                                this._refreshCallback(this._stations);
                            }
                        } catch (error) {
                            logError(error, 'Import failed');
                            this._showToast(_('Failed to import stations. Invalid file format.'));
                        }
                    }
                }
            });

            const window = this.get_root();
            if (window && window instanceof Gtk.Window) {
                fileChooser.set_transient_for(window);
            }
            fileChooser.show();
        }
    });

export default class YetAnotherRadioPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(720, 640);

        const settings = this.getSettings();

        const refreshCallback = (newStations) => {
            savedStationsPage.setStations(newStations);
            addStationsPage.setStations(newStations);
            generalSettingsPage.setStations(newStations);
        };
        
        const generalSettingsPage = new GeneralSettingsPage(settings, [], refreshCallback, window);
        const savedStationsPage = new SavedStationsPage([], refreshCallback);
        const recordingsPage = new RecordingsPage(settings, window);
        const addStationsPage = new AddStationsPage([], refreshCallback, settings, window);

        loadStations().then(stations => {
            refreshCallback(stations);
        }).catch(error => {
            logError(error, 'Failed to load stations in prefs');
            refreshCallback([]);
        });

        window.add(generalSettingsPage);
        window.add(savedStationsPage);
        window.add(recordingsPage);
        window.add(addStationsPage);

        window.connect('close-request', () => {
            addStationsPage.destroy();
            return false;
        });
    }
}

