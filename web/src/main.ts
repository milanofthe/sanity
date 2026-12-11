import { mount } from 'svelte';
import App from './App.svelte';
import './lib/app.css';
import { ui } from '$lib/state/ui.svelte';
import { bridgeErrors } from '$lib/sources/tauri';

bridgeErrors();

ui.apply();
ui.watchWidth();

mount(App, { target: document.getElementById('app')! });
