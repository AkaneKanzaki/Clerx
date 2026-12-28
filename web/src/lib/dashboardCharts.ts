import { use } from 'echarts/core';
import { BarChart } from 'echarts/charts';
import { DataZoomSliderComponent, GridComponent, LegendScrollComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

use([BarChart, GridComponent, LegendScrollComponent, TooltipComponent, DataZoomSliderComponent, CanvasRenderer]);
export { init, graphic } from 'echarts/core';
export type { EChartsType as ECharts } from 'echarts/core';
